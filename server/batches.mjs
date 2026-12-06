// 整个主页下载（本人 12-06：「增加一个能批量下 B 站/小红书/抖音作者主页所有视频」）。
// - 读列表：B 站、小红书网站自己读（listing.mjs 的 listAll）；抖音作者主页翻页要签名，网站读不了，
//   交给本人 Chrome 里的插件读（插件来 /api/batches/import 领活，一页页交回来）。
// - 视频和图文都下（本人 12-06：「主页所有的包括图文」）；抖音超过 5 分钟的视频不下（和抖音自动下载同一条规矩）。
// - 存哪：建的时候选。「存硬盘」= 外接硬盘的「作者主页/<平台>-<作者>」，满了 Windows（storage.mjs）；
//   「存手机」= 留给 App 存相册（存完网站删 Mac 上的）。
// - 同时下 3 条（抖音喜欢那边另有 6 条）。记录在 data/batches.json。
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { douyinPlanFromItem, douyinSeconds } from './extract.mjs';
import { atomicWrite } from './files.mjs';
import { identifyProfile, listAll } from './listing.mjs';
import { UserError, cut } from './platforms.mjs';
import { douyinMaxSeconds } from './douyin-likes.mjs';
import { Later, diskName, moveOut } from './storage.mjs';

const workers = 3;
const planMaxAgeMs = 90 * 60_000;
const stopAbove = 150;
const platformName = { bilibili: 'B站', douyin: '抖音', xhs: '小红书', weibo: '微博', x: 'X' };
const busyStates = ['pending', 'downloading', 'moving'];
const finished = ['disk', 'win', 'phone', 'had', 'skipped', 'failed'];

export class Batches {
  #path; #jobs; #cookies; #list = []; #plans = new Map(); #busy = new Set();
  #running = null; #abort = null; #halt = null; #lister = null; #listAbort = null; #timer = null; #saveTimer = null; #saving = Promise.resolve();
  #identify; #listAll;

  constructor(dataDir, jobs, cookies, { identify = identifyProfile, list = listAll } = {}) {
    this.#path = join(dataDir, 'batches.json');
    this.#jobs = jobs;
    this.#cookies = cookies;
    this.#identify = identify;
    this.#listAll = list;
  }

  async load() {
    try { const saved = JSON.parse(await readFile(this.#path, 'utf8')); if (Array.isArray(saved)) this.#list = saved; }
    catch (error) { if (error.code !== 'ENOENT') console.error('batches.json 读不了：', error.message); }
    // 上次读到一半（服务重启了）：B 站、小红书接着读
    for (const b of this.#list) if (b.listing === 'reading' && b.platform !== 'douyin') b.listing = 'waiting';
    this.#timer = setInterval(() => this.#tick(), 60_000);
    this.#timer.unref?.();
    setTimeout(() => this.#tick(), 5_000).unref?.();
    return this;
  }

  get view() {
    return this.#list.map(b => {
      const n = {};
      for (const i of b.items) n[i.state] = (n[i.state] ?? 0) + 1;
      return {
        id: b.id, platform: b.platform, name: b.name, input: b.input, dest: b.dest, created: b.created, paused: !!b.paused,
        listing: b.listing, listError: b.listError ?? null, total: b.total ?? null, found: b.items.length,
        done: (n.disk ?? 0) + (n.win ?? 0) + (n.phone ?? 0), had: n.had ?? 0, skipped: n.skipped ?? 0, failed: n.failed ?? 0,
        waiting: busyStates.reduce((t, s) => t + (n[s] ?? 0), 0), bytes: b.bytes ?? 0, error: b.error ?? null,
        folder: b.dest === 'disk' ? `${diskName}/作者主页/${folderOf(b)}` : null,
        current: b.items.filter(i => this.#busy.has(key(b, i))).filter((_, k) => k < 3).map(i => i.title || i.id),
        failures: b.items.filter(i => i.state === 'failed').slice(-5).map(i => ({ title: i.title || i.id, error: i.error })),
      };
    });
  }

  // 新建：{ text: 主页链接或 B 站 mid, dest: 'disk' | 'phone' }
  async create({ text, dest }) {
    if (!['disk', 'phone'].includes(dest)) throw new UserError('选一下存到哪');
    const { platform, target } = await this.#identify(text);
    if (platform === 'xhs' && !this.#cookies.pairs('xhs').length) throw new UserError('小红书要先在设置里贴 Cookie（用小号）');
    if (platform === 'x' && !this.#cookies.pairs('x').length) throw new UserError('X 要先在设置里贴小号的 Cookie（auth_token 和 ct0）');
    if (platform === 'weibo' && !this.#cookies.pairs('weibo').length) throw new UserError('微博要先登录才能读完整个主页：去设置的「微博」一栏点「扫码登录」');
    const old = this.#list.find(b => b.platform === platform && b.target === target);
    if (old && (old.listing !== 'done' || old.items.some(i => busyStates.includes(i.state)))) throw new UserError('这个主页已经在下了');
    if (old) this.#list = this.#list.filter(b => b !== old);
    const b = {
      id: randomBytes(6).toString('hex'), platform, target, input: cut(String(text).trim(), 300), name: null, dest,
      created: Date.now(), listing: 'waiting', items: [], bytes: 0, cursor: null,
    };
    // 抖音没有用户名可读：先拿主页链接里的编号顶着，插件读的时候补上作者名
    this.#list.unshift(b);
    await this.#save();
    this.#tick();
    return b.id;
  }

  async pause(id, on) {
    const b = this.#get(id);
    b.paused = !!on;
    if (on && this.#lister?.id === id) this.#listAbort?.abort(new UserError('暂停了'));
    if (!on) { b.error = null; if (b.listing === 'error') b.listing = 'waiting'; }
    await this.#save();
    this.#tick();
  }

  // 没下成的再试一次
  async retry(id) {
    const b = this.#get(id);
    for (const i of b.items) if (i.state === 'failed') Object.assign(i, { state: 'pending', error: null, plain: false });
    b.error = null;
    await this.#save();
    this.#tick();
  }

  async remove(id) {
    const b = this.#get(id);
    if (this.#lister?.id === id) this.#listAbort?.abort(new UserError('删掉了'));
    b.removed = true;
    this.#list = this.#list.filter(x => x !== b);
    await this.#save();
  }

  // ---------- 抖音：Chrome 插件来领活、交回一页 ----------
  // body：{ poll: true } 只是问有没有活；{ batchId, name, items: [aweme], cursor, end, error }
  async importDouyin(body) {
    if (body.batchId) {
      const b = this.#list.find(x => x.id === body.batchId && x.platform === 'douyin');
      if (!b) return { gone: true };
      if (typeof body.error === 'string' && body.error) {
        Object.assign(b, { listing: 'error', listError: cut(body.error.split(' · ')[0], 200) });
        console.log(`[整个主页] 抖音 ${b.name ?? b.target} 插件读不了：${cut(body.error, 300)}`);
      } else {
        if (body.name && !b.name) b.name = cut(body.name, 40);
        if (Number.isFinite(body.total) && body.total > 0) b.total = Math.floor(body.total);
        let added = 0;
        for (const raw of (body.items ?? []).slice(0, 100)) {
          const id = String(raw?.aweme_id ?? '');
          if (!/^\d{8,25}$/.test(id)) continue;
          if (!raw.images?.length && douyinSeconds(raw) > douyinMaxSeconds) { this.#add(b, { id, title: raw.desc, state: 'skipped', error: '超过 5 分钟' }); continue; }
          if (this.#add(b, { id, title: raw.desc, url: `https://www.douyin.com/video/${id}` })) {
            added++;
            try { this.#plans.set(`douyin:${id}`, { plan: douyinPlanFromItem(raw), at: Date.now() }); } catch {}
          }
        }
        b.cursor = body.cursor ?? b.cursor;
        b.listing = body.end ? 'done' : 'reading';
        if (body.end) console.log(`[整个主页] 抖音 ${b.name} 读完了，共 ${b.items.length} 条`);
        if (added) this.#tick();
      }
      this.#saveSoon();
      const waiting = b.items.filter(i => busyStates.includes(i.state)).length;
      return { ok: true, waiting, stopAbove, paused: !!b.paused };
    }
    // 领活：第一个还没读完、没暂停的抖音主页
    const b = this.#list.find(x => x.platform === 'douyin' && !x.paused && ['waiting', 'reading'].includes(x.listing));
    if (!b) return { task: null };
    const waiting = b.items.filter(i => busyStates.includes(i.state)).length;
    return { task: { batchId: b.id, secUid: b.target, cursor: b.cursor ?? 0, waiting, stopAbove } };
  }

  async shutdown() {
    clearInterval(this.#timer);
    this.#abort?.abort(new UserError('服务在关'));
    this.#listAbort?.abort(new UserError('服务在关'));
    await Promise.all([this.#running, this.#lister?.run].map(p => p?.catch(() => {})));
    clearTimeout(this.#saveTimer);
    await this.#save();
  }

  // ---------- 内部 ----------
  #get(id) { const b = this.#list.find(x => x.id === id); if (!b) throw new UserError('没有这个任务了'); return b; }

  #add(b, { id, title, url = null, state = 'pending', error = null }) {
    b.seen ??= {};
    if (b.seen[id]) return false;
    b.seen[id] = 1;
    b.items.push({ id, title: cut(String(title ?? '').replace(/\s+/g, ' ').trim(), 60), url, state, error });
    return true;
  }

  #tick() {
    this.#startLister();
    if (this.#running) return;
    if (!this.#list.some(b => !b.paused && b.items.some(i => busyStates.includes(i.state) && !this.#busy.has(key(b, i))))) return;
    this.#abort = new AbortController();
    this.#halt = null;
    const signal = this.#abort.signal;
    this.#running = Promise.all(Array.from({ length: workers }, () => this.#worker(signal)))
      .catch(error => { if (!signal.aborted) console.error('[整个主页] 出错', error.message); })
      .finally(() => {
        this.#running = null;
        this.#save();
        if (this.#halt) {
          // 要等的（Windows 不在线、硬盘满了）：下一分钟再看
          for (const b of this.#list) if (b.items.some(i => busyStates.includes(i.state))) b.error = this.#halt.message;
        } else if (!signal.aborted) {
          for (const b of this.#list) b.error = null;
          setTimeout(() => this.#tick(), 1000).unref?.();
        }
      });
  }

  // B 站、小红书：网站自己一个个读（同时只读一个主页）
  #startLister() {
    if (this.#lister) return;
    const b = this.#list.find(x => x.platform !== 'douyin' && !x.paused && x.listing === 'waiting');
    if (!b) return;
    this.#listAbort = new AbortController();
    const signal = this.#listAbort.signal;
    b.listing = 'reading';
    b.listError = null;
    const run = this.#listAll(b.platform, b.target, this.#cookies, {
      signal,
      onPage: async (items, { name, total }) => {
        if (name && !b.name) b.name = cut(name, 40);
        if (total) b.total = total;
        let added = 0;
        for (const it of items) {
          if (this.#add(b, it)) added++;
        }
        this.#saveSoon();
        if (added) this.#tick();
        // 下得慢、排得多就先等等（小红书的链接里带临时口令，读太早会过期）
        while (!signal.aborted && b.items.filter(i => busyStates.includes(i.state)).length > stopAbove) await new Promise(r => setTimeout(r, 15_000));
      },
    }).then(() => {
      b.listing = 'done';
      console.log(`[整个主页] ${platformName[b.platform]} ${b.name} 读完了，共 ${b.items.length} 条`);
    }, error => {
      if (b.removed) return;
      if (b.paused) { b.listing = 'waiting'; return; }
      b.listing = 'error';
      b.listError = error instanceof UserError ? error.message : '读主页时出错了，过一阵再点「重试读取」';
      if (!(error instanceof UserError)) console.error(`[整个主页] 读 ${b.target} 出错`, error.message);
    }).finally(() => { this.#lister = null; this.#save(); this.#tick(); });
    this.#lister = { id: b.id, run };
  }

  #next() {
    for (const b of this.#list) {
      if (b.paused) continue;
      // 上次做到一半的先做
      const half = b.items.find(i => ['downloading', 'moving'].includes(i.state) && !this.#busy.has(key(b, i)));
      if (half) return [b, half];
      const item = b.items.find(i => i.state === 'pending' && !this.#busy.has(key(b, i)));
      if (item) return [b, item];
    }
    return null;
  }

  async #worker(signal) {
    for (;;) {
      if (signal.aborted || this.#halt) return;
      const next = this.#next();
      if (!next) return;
      const [b, item] = next;
      const k = key(b, item);
      this.#busy.add(k);
      try {
        await this.#one(b, item, signal).catch(error => {
          if (signal.aborted) return;
          if (error instanceof Later) { this.#halt = error; return; }
          Object.assign(item, { state: 'failed', error: error instanceof UserError ? error.message : '没下成' });
          if (!(error instanceof UserError)) console.error(`[整个主页] ${k} 没下成`, error.message);
        });
      } finally {
        this.#busy.delete(k);
        this.#plans.delete(k);
      }
      if (b.removed) continue;
      if (finished.includes(item.state) && !b.items.some(i => busyStates.includes(i.state)) && b.listing === 'done') {
        console.log(`[整个主页] ${platformName[b.platform]} ${b.name} 全部做完了`);
      }
      this.#saveSoon();
    }
  }

  async #one(b, item, signal) {
    const k = key(b, item);
    const wait = ms => new Promise(r => setTimeout(r, ms));
    const opts = { watch: { id: `batch-${b.id}`, name: b.name ?? '整个主页' }, key: k, maxSeconds: b.platform === 'douyin' ? douyinMaxSeconds : null };
    while (item.state === 'pending') {
      if (signal.aborted) throw signal.reason;
      const preset = this.#plans.get(k);
      const added = preset && Date.now() - preset.at < planMaxAgeMs
        ? await this.#jobs.addPlanAndSave(item.url, preset.plan, opts)
        : await this.#jobs.addAndSave(item.url, opts);
      if (added.error && /已经有|队列满/.test(added.error)) { await wait(5000); continue; }
      if (added.error) throw new UserError('没加进下载队列：' + added.error);
      // 以前下过（关注主页、抖音喜欢、手动贴的）：已经存走了就不再下
      if (added.duplicate) {
        const job = this.#jobs.findByKey(k);
        if (!job || job.phoneSaved || (job.archived && job.archived !== '搬运中')) { Object.assign(item, { state: 'had', where: job?.archived ?? (job?.phoneSaved ? '手机' : null) }); return; }
      }
      item.state = 'downloading';
      this.#saveSoon();
    }
    let job;
    for (;;) {
      if (signal.aborted) throw signal.reason;
      job = this.#jobs.findByKey(k);
      if (!job) throw new UserError('下载任务不见了');
      if (job.status === 'failed' && job.tooLong) { Object.assign(item, { state: 'skipped', error: '超过 5 分钟' }); return; }
      if (job.status === 'failed') {
        // 插件给的地址可能过期了：按链接正常解析再下一次
        if (!item.plain) { item.plain = true; if (!this.#jobs.retry(job.id)) item.plain = false; await wait(3000); continue; }
        throw new UserError(job.error ?? '没下成');
      }
      if (job.status === 'done') break;
      await wait(2000);
    }
    const size = (job.kind === 'images' ? (job.files ?? []).reduce((t, f) => t + (f.size ?? 0), 0) : job.file?.size) ?? 0;
    item.size = size;
    if (job.phoneSaved || (job.archived && job.archived !== '搬运中')) { item.state = 'had'; return; }
    if (b.dest === 'phone') { b.bytes += size; item.state = 'phone'; return; }
    item.state = 'moving';
    await this.#jobs.markArchived(job.id, '搬运中');
    const where = await moveOut(this.#jobs.filesOf(job, { anyway: true }), size, { folder: `作者主页/${folderOf(b)}`, winBase: 'author-pages', signal, tag: item.id });
    await this.#jobs.markArchived(job.id, where.label, { deleteFiles: true });
    b.bytes += size;
    item.state = where.kind;
  }

  #saveSoon() {
    if (this.#saveTimer) return;
    this.#saveTimer = setTimeout(() => { this.#saveTimer = null; this.#save(); }, 5000);
    this.#saveTimer.unref?.();
  }

  #save() {
    const snapshot = JSON.stringify(this.#list);
    const run = this.#saving.then(() => atomicWrite(this.#path, snapshot));
    this.#saving = run.catch(error => console.error('batches.json 写不进去', error.message));
    return run.catch(() => {});
  }
}

const key = (b, i) => `${b.platform}:${i.id}`;
const folderOf = b => `${platformName[b.platform]}-${b.name || b.target.slice(-8)}`;
