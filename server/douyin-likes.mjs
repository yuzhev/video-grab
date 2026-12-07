// 抖音「喜欢」自动下载（设置里填自己的抖音号，「喜欢」要设成公开）。
// - 公开分享页只给最新 15 条（再往下要登录，登录那条路被抖音的防机器人校验挡着，不绕）。
//   所以每 30 分钟看一次最新 15 条，有没见过的就下：两次之间点的喜欢不超过 15 条就一条不漏。
// - 下原画质：每条用视频编号走正常的下载流程（打开视频页拿最高一档）。
// - 存哪（本人定的）：先存手机，累计 20 GB；然后存外接硬盘（留 20 GB 不用）；
//   再满了存 Windows 的 F 盘、G 盘（各留 50 GB）。存硬盘和 Windows 的不往手机传，Mac 上的那份传完就删。
// - 进度存在 data/douyin-likes.json。
// - 全部的喜欢（12-05 本人：5.5 万条全部下完）：公开页只给 15 条，所以写了一个只给本人用的 Chrome 插件
//   （chrome-extension/），在本人登录着的 Chrome 抖音页面里一页页读「喜欢」，交到 /api/douyin-likes/import。
//   插件读到的那条里已经有下载地址，直接用（地址过期了再按链接正常解析）。同时下 workers 条。
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { withPage } from './browser.mjs';
import { douyinPlanFromItem, douyinSeconds } from './extract.mjs';
import { atomicWrite } from './files.mjs';
import { UserError, cut } from './platforms.mjs';
import { Later, diskName, moveOut } from './storage.mjs';

const intervalMs = 30 * 60_000;
const phoneQuota = 20 * 1024 ** 3;
const folder = name => `抖音喜欢-${name}`;
const workers = 6;
// 本人 12-05：抖音自动下载的视频超过 5 分钟不下（图文不管）
export const douyinMaxSeconds = 5 * 60;
const tooLong = a => !a?.images?.length && douyinSeconds(a) > douyinMaxSeconds;
// 插件交来的下载地址过一阵会失效：超过这么久的不用，改成正常解析
const planMaxAgeMs = 90 * 60_000;
// 排队等下载的超过这么多，插件先停下别再读（读太早地址会过期）
const stopAbove = 200;
const busyStates = ['pending', 'downloading', 'moving'];

export class DouyinLikes {
  #path; #jobs; #state; #timer = null; #running = null; #abort = null; #saving = Promise.resolve();
  #index = new Map(); #plans = new Map(); #busy = new Set(); #halt = null; #saveTimer = null; #recent = [];

  constructor(dataDir, jobs) {
    this.#path = join(dataDir, 'douyin-likes.json');
    this.#jobs = jobs;
    this.#state = { enabled: false, secUid: null, name: null, seen: [], items: [], bytes: { phone: 0, disk: 0, win: 0 }, lastCheck: null, nextCheck: null, error: null };
  }

  async load() {
    try { Object.assign(this.#state, JSON.parse(await readFile(this.#path, 'utf8'))); }
    catch (error) { if (error.code !== 'ENOENT') console.error('douyin-likes.json 读不了：', error.message); }
    for (const i of this.#state.items) this.#index.set(i.id, i);
    this.#timer = setInterval(() => this.#tick(), 60_000);
    this.#timer.unref?.();
    // 上次没收尾的（下到一半、等着搬到硬盘/Windows 的）接着做
    setTimeout(() => this.#tick(true), 15_000).unref?.();
    return this;
  }

  get view() {
    const s = this.#state;
    const n = { pending: 0, downloading: 0, moving: 0, phone: 0, disk: 0, win: 0, failed: 0, skipped: 0 };
    for (const i of s.items) n[i.state] = (n[i.state] ?? 0) + 1;
    const brief = i => ({ id: i.id, title: i.title, state: i.state, error: i.error ?? null, size: i.size ?? null });
    return {
      enabled: s.enabled, name: s.name, diskName, lastCheck: s.lastCheck, nextCheck: s.enabled ? s.nextCheck : null, error: s.error,
      running: !!this.#running, current: [...this.#busy].map(id => this.#index.get(id)).filter(Boolean).map(brief),
      bytes: s.bytes, phoneQuota, total: s.items.length,
      done: n.phone + n.disk + n.win, waiting: n.pending + n.downloading + n.moving, failed: n.failed, skipped: n.skipped, maxMinutes: douyinMaxSeconds / 60,
      where: { phone: n.phone, disk: n.disk, win: n.win },
      ext: s.ext ?? null,
      recent: this.#recent.map(id => this.#index.get(id)).filter(Boolean).map(brief),
    };
  }

  // Chrome 插件交来一页「喜欢」：{ secUid, items: [抖音接口里的 aweme], page, end, totalHint }
  async importItems(body) {
    const s = this.#state;
    if (body.secUid && s.secUid && body.secUid !== s.secUid) throw new UserError(`插件读到的不是「${s.name}」的喜欢，请在 Chrome 里登录这个号再打开「喜欢」`);
    // 插件读不到内容时交来的诊断（每种请求方式抖音回的状态和长度）：记进日志
    if (typeof body.debug === 'string' && body.debug) { console.log('[抖音喜欢] 插件读不到：' + body.debug.replace(/[\r\n]/g, ' ').slice(0, 1500)); s.ext = { pages: 0, imported: 0, first: Date.now(), ...(s.ext ?? {}), debug: body.debug.slice(0, 500), debugAt: Date.now() }; }
    let added = 0, known = 0, broken = 0;
    for (const raw of (body.items ?? []).slice(0, 100)) {
      const id = String(raw?.aweme_id ?? '');
      if (!/^\d{8,25}$/.test(id)) { broken++; continue; }
      if (this.#index.has(id)) { known++; continue; }
      let plan = null;
      try { plan = douyinPlanFromItem(raw); } catch { /* 地址用不了：到时候按链接正常解析 */ }
      const item = { id, title: cut(String(raw.desc ?? '').replace(/\s+/g, ' ').trim(), 60), author: cut(raw.author?.nickname, 40), state: 'pending', found: Date.now(), via: 'ext' };
      if (tooLong(raw)) Object.assign(item, { state: 'skipped', seconds: douyinSeconds(raw) });
      s.items.push(item);
      this.#index.set(id, item);
      if (plan && item.state === 'pending') this.#plans.set(id, { plan, at: Date.now() });
      added++;
    }
    // 插件只是来问「排了多少」的（空的一页）不算读了一页
    if (body.items?.length || body.end) {
      const ext = s.ext ?? (s.ext = { pages: 0, imported: 0, first: Date.now() });
      // end 读完一次就一直留着：插件读完后再点「开始」会从头重读，那时交来的页不带 end，
      // 以前会把它冲掉，进度又按抖音说的总数算、卡在 52%（12-06 本人截图）
      Object.assign(ext, { pages: ext.pages + 1, imported: ext.imported + added, last: Date.now(), end: !!body.end || !!ext.end });
    }
    if (s.ext && Number.isFinite(body.totalHint) && body.totalHint > 0) s.ext.totalHint = Math.floor(body.totalHint);
    if (added) console.log(`[抖音喜欢] 插件交来 ${added} 条（已有 ${known} 条）`);
    // 一整页都是已有的：每 20 页记一次读到哪个年月（作品号前 32 位是发布时间），看插件是不是在原地打转
    else if (body.items?.length && s.ext && s.ext.pages % 20 === 0) {
      const when = body.items.map(r => { try { return new Date(Number(BigInt(String(r.aweme_id)) >> 32n) * 1000).toISOString().slice(0, 7); } catch { return '?'; } });
      console.log(`[抖音喜欢] 第 ${s.ext.pages} 页全是已有的（${known} 条），发布于 ${[...new Set(when)].join('、')}`);
    }
    this.#saveSoon();
    if (added) this.#tick();
    const waiting = s.items.reduce((t, i) => t + (busyStates.includes(i.state) ? 1 : 0), 0);
    return { added, known, broken, waiting, stopAbove, total: s.items.length, halted: s.error ?? null };
  }

  // 开关：第一次打开时记下账号
  async setup({ secUid, name }) {
    Object.assign(this.#state, { enabled: true, secUid, name, nextCheck: Date.now() });
    await this.#save();
    this.#tick();
  }
  async setEnabled(on) {
    this.#state.enabled = !!on;
    if (on) this.#state.nextCheck = Date.now();
    await this.#save();
    if (on) this.#tick();
  }
  checkNow() { this.#state.nextCheck = Date.now(); this.#tick(); }

  async shutdown() {
    clearInterval(this.#timer);
    this.#abort?.abort(new UserError('服务在关'));
    await this.#running?.catch(() => {});
    clearTimeout(this.#saveTimer);
    await this.#save();
  }

  #tick() {
    if (this.#running) return;
    const s = this.#state;
    const due = s.enabled && s.secUid && (s.nextCheck ?? 0) <= Date.now();
    const work = s.items.some(i => busyStates.includes(i.state));
    if (!due && !work) return;
    this.#abort = new AbortController();
    this.#running = this.#round(due, this.#abort.signal)
      .catch(error => {
        s.error = error instanceof UserError ? error.message : '这次没查成，稍后会再试';
        if (!(error instanceof UserError)) console.error('[抖音喜欢] 出错', error.message);
      })
      .finally(() => {
        this.#running = null;
        this.#save();
        // 跑的时候插件又交来新的：接着跑（停下是因为要等 Windows 之类的，就等下一分钟）
        if (!this.#halt && !this.#abort?.signal.aborted && s.items.some(i => busyStates.includes(i.state))) setTimeout(() => this.#tick(), 1000).unref?.();
      });
  }

  async #round(check, signal) {
    const s = this.#state;
    if (check) {
      s.lastCheck = Date.now();
      s.nextCheck = Date.now() + intervalMs + (Math.random() * 2 - 1) * 5 * 60_000;
      // 上次没下成的（多半是抖音临时限流），每次查的时候再试，最多 3 次
      for (const i of s.items) if (i.state === 'failed' && (i.tries ?? 1) < 3) Object.assign(i, { state: 'pending', error: null, tries: (i.tries ?? 1) + 1 });
      const list = await this.#latest(signal);
      const fresh = list.filter(a => !this.#index.has(a.id));
      // 新点的喜欢插到最前面先下（本人：从最近的开始下）
      for (const a of fresh.reverse()) { const item = { id: a.id, title: a.title, state: a.tooLong ? 'skipped' : 'pending', found: Date.now(), first: true }; s.items.push(item); this.#index.set(a.id, item); }
      s.error = null;
      if (fresh.length) console.log(`[抖音喜欢] ${s.name} 有 ${fresh.length} 条新的喜欢`);
      await this.#save();
    }
    this.#halt = null;
    if (s.error && !check) s.error = null;
    await Promise.all(Array.from({ length: workers }, () => this.#worker(signal)));
    if (this.#halt) s.error = this.#halt.message;
  }

  // 下一条：上次做到一半的 → 新点的 → 按插件交来的顺序（从新到旧）
  #next() {
    let best = null, rank = 9;
    for (const i of this.#state.items) {
      if (!busyStates.includes(i.state) || this.#busy.has(i.id)) continue;
      const r = i.state !== 'pending' ? 0 : i.first ? 1 : 2;
      if (r < rank) { best = i; rank = r; if (r === 0) break; }
    }
    return best;
  }

  async #worker(signal) {
    for (;;) {
      if (signal.aborted) throw signal.reason;
      if (this.#halt) return;
      const item = this.#next();
      if (!item) return;
      this.#busy.add(item.id);
      try {
        await this.#one(item, signal).catch(error => {
          if (signal.aborted) throw error;
          if (error instanceof Later) { this.#halt = error; return; }
          Object.assign(item, { state: 'failed', error: error instanceof UserError ? error.message : '没下成' });
          console.error(`[抖音喜欢] ${item.id} 没下成`, error.message);
        });
      } finally {
        this.#busy.delete(item.id);
        this.#plans.delete(item.id);
      }
      if (['phone', 'disk', 'win', 'failed', 'skipped'].includes(item.state)) { this.#recent = [item.id, ...this.#recent.filter(x => x !== item.id)].slice(0, 8); }
      this.#saveSoon();
    }
  }

  // 公开分享页上最新的 15 条喜欢
  async #latest(signal) {
    const got = await withPage([], async page => {
      const reply = new Promise(done => {
        page.on('response', async r => {
          if (!r.url().includes('/web/api/v2/aweme/like/')) return;
          try { const j = await r.json(); if (Array.isArray(j?.aweme_list)) done(j); } catch {}
        });
      });
      await page.goto(`https://www.iesdouyin.com/share/user/${this.#state.secUid}`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      await page.waitForTimeout(3000);
      await page.getByText(/^喜欢/).first().click({ timeout: 10_000 }).catch(() => {});
      return Promise.race([reply, new Promise(done => setTimeout(() => done(null), 25_000))]);
    }, { mobile: true, signal });
    if (!got) throw new UserError('抖音没给出喜欢列表（可能又设成私密了，或者暂时限流），稍后再试');
    return got.aweme_list.filter(a => /^\d{8,25}$/.test(String(a.aweme_id))).map(a => ({ id: String(a.aweme_id), title: cut(a.desc, 60), tooLong: tooLong(a) }));
  }

  // 一条：下载（走正常的下载队列，原画质）→ 按额度决定存手机 / 硬盘 / Windows
  async #one(item, signal) {
    const s = this.#state;
    const key = `douyin:${item.id}`;
    const wait = ms => new Promise(r => setTimeout(r, ms));
    while (item.state === 'pending') {
      if (signal.aborted) throw signal.reason;
      const url = `https://www.douyin.com/video/${item.id}`;
      const watch = { id: 'douyin-likes', name: '抖音喜欢' };
      const preset = this.#plans.get(item.id);
      const added = preset && Date.now() - preset.at < planMaxAgeMs
        ? await this.#jobs.addPlanAndSave(url, preset.plan, { watch, key, maxSeconds: douyinMaxSeconds })
        : await this.#jobs.addAndSave(url, { watch, key, maxSeconds: douyinMaxSeconds });
      // 下载队列满了（别的也在下）：等一会儿再交
      if (added.error && /已经有|队列满/.test(added.error)) { await wait(5000); continue; }
      if (added.error) throw new UserError('没加进下载队列：' + added.error);
      item.state = 'downloading';
      this.#saveSoon();
    }
    let job;
    for (;;) {
      if (signal.aborted) throw signal.reason;
      job = this.#jobs.findByKey(key);
      if (!job) throw new UserError('下载任务不见了');
      if (job.status === 'failed' && job.tooLong) { Object.assign(item, { state: 'skipped', seconds: job.tooLong }); return; }
      if (job.status === 'failed') {
        // 插件给的地址可能过期了：按链接正常解析再下一次
        if (!item.plain) { item.plain = true; if (!this.#jobs.retry(job.id)) item.plain = false; await wait(3000); continue; }
        throw new UserError(job.error ?? '没下成');
      }
      if (job.status === 'done') break;
      await wait(2000);
    }
    const files = this.#jobs.filesOf(job, { anyway: true });
    const size = (job.kind === 'images' ? (job.files ?? []).reduce((t, f) => t + (f.size ?? 0), 0) : job.file?.size) ?? 0;
    item.size = size;
    item.jobId = job.id;
    if (item.state === 'downloading') {
      // 手机还没满 20 GB：留给 App 存进手机（存完网站会删 Mac 上的）
      if (s.bytes.phone + size <= phoneQuota) {
        s.bytes.phone += size;
        item.state = 'phone';
        return;
      }
      item.state = 'moving';
      this.#saveSoon();
    }
    // 搬到硬盘或 Windows：先挡住 App，别往手机传
    await this.#jobs.markArchived(job.id, '搬运中');
    const where = await moveOut(files, size, { folder: folder(this.#state.name ?? '抖音'), winBase: 'douyin-likes', signal, tag: item.id });
    await this.#jobs.markArchived(job.id, where.label, { deleteFiles: true });
    s.bytes[where.kind] += size;
    item.state = where.kind;
    item.where = where.label;
  }

  // 条数多（几万条），不每条都写：攒几秒写一次
  #saveSoon() {
    if (this.#saveTimer) return;
    this.#saveTimer = setTimeout(() => { this.#saveTimer = null; this.#save(); }, 5000);
    this.#saveTimer.unref?.();
  }

  #save() {
    const snapshot = JSON.stringify(this.#state);
    const run = this.#saving.then(() => atomicWrite(this.#path, snapshot));
    this.#saving = run.catch(error => console.error('douyin-likes.json 写不进去', error.message));
    return run.catch(() => {});
  }
}
