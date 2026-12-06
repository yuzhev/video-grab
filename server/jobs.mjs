// 下载任务：贴链接 → 认平台 → 解析出最清楚的一份 → 下到 data/files → 能在手机上存到相册或下载。
// 同时最多跑 2 条，排队最多 20 条；下好的文件留 7 天自动删（也能手动删）。任务列表存在 data/jobs.json，服务重启后还在。
//
// 不丢文件（审查第 1 轮第 4 条）：
// - jobs.json 的写入排队一个一个来；下完、删除这种关键变化等写盘成功才算数，关服务前把没写的写完。
// - 启动时只删认得出的临时文件（<id>.part*、*.merging.mp4）。jobs.json 读不了就一个文件都不删。
//   没登记在任务里的成品不马上删，放满 7 天（按修改时间）再删。
import { randomBytes } from 'node:crypto';
import { mkdir, open, readFile, readdir, rename, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { fetchToFile, imageSize, merge, probe } from './download.mjs';
import { extract } from './extract.mjs';
import { atomicWrite } from './files.mjs';
import { UserError, cut, findLink, identify, mediaAllowed, platformOf } from './platforms.mjs';

const keepMs = 7 * 24 * 3600_000;
const maxJobs = 200;
const maxPending = 40;
const failKeepMs = 3 * 24 * 3600_000;
const concurrency = 8;   // 本人 12-05：下载能更快吗（原来 2 条一起；10 条怕小红书判这台 Mac 的网络异常）
const extOf = { video: 'm4s', audio: 'm4a', 'video+audio': 'mp4' };
const idPattern = /^[a-z0-9]{12}$/;
const tempName = /^[a-z0-9]{12}\.(part\d+\.\w+|mp4\.merging\.mp4)$/;
const ownName = /^[a-z0-9]{12}\.(mp4|cover\.jpg|\d{1,3}\.(jpg|png|webp|gif|heic|avif)|\d{1,3}\.live\.mp4)$/;   // 本网站自己的成品、封面、图文的图
const imageName = id => new RegExp(`^${id}\\.\\d{1,3}\\.(jpg|png|webp|gif|heic|avif|live\\.mp4)$`);
const imageExt = { jpg: 'jpg', png: 'png', webp: 'webp', gif: 'gif', heic: 'heic', avif: 'avif' };

// 看文件头认图片格式（不信服务器给的类型）
async function sniffImage(path) {
  const handle = await open(path, 'r');
  try {
    const { buffer } = await handle.read(Buffer.alloc(16), 0, 16, 0);
    if (buffer[0] === 0xff && buffer[1] === 0xd8) return 'jpg';
    if (buffer.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) return 'png';
    if (buffer.toString('latin1', 0, 4) === 'RIFF' && buffer.toString('latin1', 8, 12) === 'WEBP') return 'webp';
    if (buffer.toString('latin1', 0, 4) === 'GIF8') return 'gif';
    const brand = buffer.toString('latin1', 4, 12);
    if (/^ftyp(heic|heix|mif1|msf1)/.test(brand)) return 'heic';
    if (/^ftypavi[fs]/.test(brand)) return 'avif';
    return null;
  } finally { await handle.close(); }
}
const finalName = id => `${id}.mp4`;
const coverName = id => `${id}.cover.jpg`;

export class Jobs {
  #dir; #files; #jobs = new Map(); #queue = []; #running = 0; #aborts = new Map(); #cookies;
  #active = new Set();
  #saving = Promise.resolve(); #dirty = false; #saveTimer = null; #runs = new Set(); #closing = false;

  constructor(dataDir, cookies) {
    this.#dir = dataDir;
    this.#files = join(dataDir, 'files');
    this.#cookies = cookies;
  }

  get filesDir() { return this.#files; }

  async load() {
    await mkdir(this.#files, { recursive: true, mode: 0o700 });
    let readable = true;
    const resume = [];
    try {
      const saved = JSON.parse(await readFile(join(this.#dir, 'jobs.json'), 'utf8'));
      if (!Array.isArray(saved)) throw new Error('不是列表');
      for (const job of saved) {
        if (!idPattern.test(job?.id ?? '')) continue;
        // 文件名只认和任务号对得上的
        if (job.file && job.file.name !== finalName(job.id)) job.file = null;
        // 以前关注自动下的任务没有 key：用平台和作品编号补上，免得同一条又下一遍（审查第 4 轮第 3 条）
        if (job.watch && !job.key && job.platform && job.sourceId) job.key = `${job.platform}:${job.sourceId}`;
        if (job.kind === 'images') {
          job.files = Array.isArray(job.files) ? job.files.filter(f => imageName(job.id).test(f?.name ?? '')) : [];
          if (job.status === 'done' && !job.files.length) Object.assign(job, { status: 'failed', error: '文件找不到了，点「重试」重新下' });
        }
        if (job.cover && job.cover !== coverName(job.id)) job.cover = null;
        if (job.status === 'done' && job.kind !== 'images' && !job.file) Object.assign(job, { status: 'failed', error: '文件找不到了，点「重试」重新下' });
        if (!['done', 'failed'].includes(job.status)) {
          // 关注主页自动下的：重启后自动接着下；手动加的：标失败让本人点重试（审查第 3 轮第 2 条）
          if (job.watch) { Object.assign(job, { status: 'queued', progress: null }); resume.push(job.id); }
          else Object.assign(job, { status: 'failed', error: '服务重启时这条还没下完，点「重试」', progress: null });
        }
        this.#jobs.set(job.id, job);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') {
        readable = false;
        // 坏了的索引另存一份留着，不被新列表覆盖（复审第 8 条）
        const keep = join(this.#dir, `jobs.json.broken-${Date.now()}`);
        await rename(join(this.#dir, 'jobs.json'), keep).catch(() => {});
        console.error(`jobs.json 读不了，已另存为 ${keep}，这次不清理任何文件：`, error.message);
      }
    }
    if (readable) {
      const known = new Set([...this.#jobs.values()].flatMap(j => [j.file?.name, j.cover, ...(j.files ?? []).map(f => f.name)].filter(Boolean)));
      const now = Date.now();
      for (const name of await readdir(this.#files).catch(() => [])) {
        if (known.has(name)) continue;
        const path = join(this.#files, name);
        if (tempName.test(name)) { await unlink(path).catch(() => {}); continue; }
        const info = await stat(path).catch(() => null);
        if (ownName.test(name) && info?.isFile() && now - info.mtimeMs > keepMs) await unlink(path).catch(() => {});
      }
      // 登记了但文件不在的
      for (const job of this.#jobs.values()) {
        if (job.status !== 'done' || job.phoneSaved || job.archivedFiles) continue;
        if (job.kind === 'images') {
          // 图文缺了几张：留下还在的，提示一句；一张都不剩才算失败（审查第 3 轮第 9 条）
          const present = [];
          for (const f of job.files ?? []) if (await stat(join(this.#files, f.name)).catch(() => null)) present.push(f);
          if (present.length < (job.files ?? []).length) {
            job.notes = [...(job.notes ?? []).filter(n => !n.startsWith('有 ')), `有 ${(job.files ?? []).length - present.length} 个文件找不到了`];
            job.files = present;
          }
          // 以前用 ffprobe 读的 HEIC 尺寸不对：重读一次
          for (const f of present) {
            if (f.type === 'image' && f.name.endsWith('.heic') && !f.sized) {
              const size = await imageSize(join(this.#files, f.name));
              if (size) Object.assign(f, size, { sized: true });
            }
          }
          if (job.meta && present.length) {
            const best = present.filter(f => f.type === 'image').reduce((a, b) => ((b.width ?? 0) * (b.height ?? 0) > (a.width ?? 0) * (a.height ?? 0) ? b : a), {});
            if (best.width) Object.assign(job.meta, { width: best.width, height: best.height });
          }
          if (!present.some(f => f.type === 'image')) Object.assign(job, { status: 'failed', error: '文件找不到了，点「重试」重新下' });
          else if (job.meta) Object.assign(job.meta, { count: present.filter(f => f.type === 'image').length, lives: present.filter(f => f.type === 'live').length });
          continue;
        }
        const names = [job.file?.name];
        const missing = names.some(n => !n) || (await Promise.all(names.map(n => stat(join(this.#files, n)).then(() => false, () => true)))).some(Boolean);
        if (missing) {
          Object.assign(job, { status: 'failed', error: '文件找不到了，点「重试」重新下', file: null });
        }
      }
      await this.cleanup();
    }
    for (const id of resume) this.#queue.push(id);
    this.#pump();
    return this;
  }

  get list() {
    return [...this.#jobs.values()].sort((a, b) => b.created - a.created).map(publicView);
  }

  get(id) { return this.#jobs.get(id) ?? null; }

  // 返回 { job } 或 { error }
  // 关注主页用：同一条作品（key）只建一个任务，并且等任务写盘成功才算交出去（审查第 4 轮第 1、3 条）。
  // 返回 { job } 新建了 | { duplicate } 已经有了 | { retried } 以前失败的那条重新排上了 | { error } 这次没交出去
  // maxSeconds：视频超过这么长就不下（本人 12-05：抖音自动下载的超过 5 分钟不下）
  async addAndSave(url, { watch, key, plan = null, maxSeconds = null }) {
    const old = [...this.#jobs.values()].find(j => j.key === key);
    if (old) {
      if (old.status !== 'failed') return { duplicate: true };
      if (!this.retry(old.id)) return { error: '以前没下成的那条现在不能重试（正在收尾或队列满了）' };
      try { await this.saveNow(); } catch (error) { return { error: '记录写不进去：' + error.message }; }
      return { retried: true };
    }
    const result = this.add(url, { watch, key, plan, maxSeconds });
    if (result.error) return result;
    try {
      await this.saveNow();
    } catch (error) {
      // 没写进去就当没加：从队列里拿掉，下次再交
      this.#aborts.get(result.job.id)?.abort(new Error('没写进记录'));
      this.#queue = this.#queue.filter(x => x !== result.job.id);
      this.#jobs.delete(result.job.id);
      return { error: '记录写不进去：' + error.message };
    }
    return result;
  }

  // 已经知道下载地址的（Chrome 插件在抖音页面里读到的）：先直接用这些地址下，省掉每条开一次页面。
  // 地址只用一次：没下成的话，重试时按链接正常解析（地址可能过期了）。
  // （排进队列之前就挂上：一排进去可能马上开跑）
  addPlanAndSave(url, plan, { watch, key, maxSeconds = null }) { return this.addAndSave(url, { watch, key, plan, maxSeconds }); }

  findByKey(key) { return [...this.#jobs.values()].find(j => j.key === key) ?? null; }

  // 下好的文件：[{ path, name }]（name 是给人看的文件名）。anyway：已存进手机、Mac 上删了的也算出文件名（点赞清理删另存时要用）
  filesOf(job, { anyway = false } = {}) {
    if (job?.status !== 'done' || ((job.phoneSaved || job.archivedFiles) && !anyway)) return [];
    const base = downloadName(job).replace(/\.mp4$/, '');
    if (job.kind === 'images') {
      return (job.files ?? []).map(f => ({ path: join(this.#files, f.name), name: `${base} ${String(f.index).padStart(2, '0')}${f.type === 'live' ? ' 实况' : ''}.${f.name.split('.').pop()}` }));
    }
    return job.file ? [{ path: join(this.#files, job.file.name), name: `${base}.mp4` }] : [];
  }

  add(text, { watch = null, key = null, plan = null, maxSeconds = null } = {}) {
    if (this.#closing) return { error: '服务正在重启，稍等几秒再试' };
    const url = findLink(text);
    if (!url) return { error: '没找到抖音、小红书、B 站或微博的链接，在 App 里「分享 → 复制链接」整段贴过来就行' };
    let info;
    try { info = identify(url); } catch (error) { return { error: error.message }; }
    if (this.#pendingCount() >= maxPending) return { error: `正在下的已经有 ${maxPending} 条了，等下完几条再加` };
    const job = {
      id: randomBytes(9).toString('base64url').toLowerCase().replace(/[^a-z0-9]/g, 'x').slice(0, 12),
      input: url, platform: platformOf(url), sourceId: info?.id ?? null,
      status: 'queued', created: Date.now(), title: null, author: null, notes: [], progress: null,
      watch: watch ? { id: watch.id, name: watch.name ?? null } : null, key,
    };
    if (plan) job.presetPlan = plan;
    if (maxSeconds) job.maxSeconds = maxSeconds;
    this.#jobs.set(job.id, job);
    this.#trim();
    this.#queue.push(job.id);
    this.#save();
    this.#pump();
    return { job: publicView(job) };
  }

  retry(id) {
    const job = this.#jobs.get(id);
    // 上一次还没完全收尾（还在清理文件）时不许重来，免得两次共用文件互相删（审查第 3 轮第 4 条）
    if (!job || job.status !== 'failed' || this.#closing || this.#active.has(id) || this.#pendingCount() >= maxPending) return false;
    Object.assign(job, { status: 'queued', error: null, progress: null, notes: [], created: Date.now() });
    this.#queue.push(id);
    this.#save();
    this.#pump();
    return true;
  }

  // App 把这一条整个存进手机相册了：删掉 Mac 上的文件，只留记录（本人 12-05：「不用在 mac 上留」）
  // 点赞清理另存在 ~/Downloads 的那份不归这里管。
  async markSaved(id) {
    const job = this.#jobs.get(id);
    if (!job || job.status !== 'done') return false;
    if (job.phoneSaved) return true;
    job.phoneSaved = Date.now();
    try { await this.saveNow(); } catch (error) { job.phoneSaved = null; throw error; }
    for (const name of [job.file?.name, ...(job.files ?? []).map(f => f.name)].filter(Boolean)) await unlink(join(this.#files, name)).catch(() => {});
    return true;
  }

  // 抖音喜欢存到硬盘 / Windows 的：不往手机传（对 App 来说就当「已经存过了」），搬完删 Mac 上的文件
  async markArchived(id, label, { deleteFiles = false } = {}) {
    const job = this.#jobs.get(id);
    if (!job || job.status !== 'done') return false;
    job.archived = label;
    await this.saveNow();
    if (deleteFiles) for (const name of [job.file?.name, ...(job.files ?? []).map(f => f.name)].filter(Boolean)) await unlink(join(this.#files, name)).catch(() => {});
    if (deleteFiles) job.archivedFiles = true;
    return true;
  }

  // 手机直接从平台下好、存进相册的：只记一条下载记录（Mac 上没有文件；封面另下一张小图给网页看）
  async addPhoneRecord(info, { coverUrl, referer } = {}) {
    if (this.#closing) return null;
    const job = {
      id: randomBytes(9).toString('base64url').toLowerCase().replace(/[^a-z0-9]/g, 'x').slice(0, 12),
      input: String(info.input ?? '').slice(0, 500), platform: platformOf(info.input ?? '') ?? info.platform ?? null,
      sourceId: String(info.sourceId ?? '').slice(0, 40) || null, status: 'done', created: Date.now(), finished: Date.now(),
      title: cut(info.title, 120) || null, author: cut(info.author, 60) || null,
      kind: info.kind === 'images' ? 'images' : 'video', notes: [], phone: true, phoneSaved: Date.now(),
      meta: info.meta && typeof info.meta === 'object' ? { width: Number(info.meta.width) || null, height: Number(info.meta.height) || null, count: Number(info.meta.count) || null, duration: Number(info.meta.duration) || null } : null,
      size: Number(info.size) || null, files: [],
    };
    this.#jobs.set(job.id, job);
    this.#trim();
    await this.saveNow();
    if (coverUrl && mediaAllowed(coverUrl)) {
      fetchToFile([{ url: coverUrl }], join(this.#files, coverName(job.id)), { referer, minBytes: 64, maxBytes: 20 * 1024 ** 2 })
        .then(() => { job.cover = coverName(job.id); this.#save(); }, () => {});
    }
    return job;
  }

  async remove(id) {
    const job = this.#jobs.get(id);
    if (!job) return false;
    // 先把「删掉了」写进记录，写成功才算删（复审第 2 条）
    this.#jobs.delete(id);
    try { await this.saveNow(); } catch (error) { this.#jobs.set(id, job); throw error; }
    this.#aborts.get(id)?.abort(new Error('已删除'));
    this.#queue = this.#queue.filter(x => x !== id);
    await this.#deleteFiles(job);
    return true;
  }

  async cleanup() {
    const now = Date.now();
    // 点赞清理下的、还没存进手机的不删：点赞已经取消了，Mac 上那份可能是唯一的一份
    const old = [...this.#jobs.values()].filter(j => ['done', 'failed'].includes(j.status) && now - (j.finished ?? j.created) > keepMs
      && !(j.watch?.id === 'likes' && j.status === 'done' && !j.phoneSaved));
    if (!old.length) return;
    for (const job of old) this.#jobs.delete(job.id);
    try { await this.saveNow(); } catch { for (const job of old) this.#jobs.set(job.id, job); return; }
    for (const job of old) await this.#deleteFiles(job);
  }

  // 关服务：停掉正在下的，等它们收尾，再把没写的写完
  async stop() {
    this.#closing = true;   // 不再从队列里拿新任务（复审第 4 条）
    for (const c of this.#aborts.values()) c.abort(new Error('服务在关'));
    await Promise.allSettled([...this.#runs]);
    await this.saveNow();
  }

  #pendingCount() { return [...this.#jobs.values()].filter(j => !['done', 'failed'].includes(j.status)).length; }

  #trim() {
    // 只清失败的、和文件已经不在 Mac 上的（存进手机了、搬到硬盘/Windows 了）；还等着存进手机的不清（12-05：抖音喜欢量大，会超过 200 条）
    const gone = j => j.phoneSaved || (j.archived && j.archived !== '搬运中');
    // 失败的留 3 天给本人看、点重试（12-06：等着存进手机的一多，刚失败的 B 站那条下一次加任务时就被清掉了，什么都没留下）
    const oldFail = j => j.status === 'failed' && Date.now() - (j.finished ?? j.created) > failKeepMs;
    // 先清已经存走的，再清放了 3 天的失败记录；都按从旧到新
    const done = [...this.#jobs.values()].filter(j => oldFail(j) || (j.status === 'done' && gone(j)))
      .sort((a, b) => (a.status === 'failed') - (b.status === 'failed') || a.created - b.created);
    const drop = [];
    while (this.#jobs.size > maxJobs && done.length) { const j = done.shift(); this.#jobs.delete(j.id); drop.push(j); }
    if (drop.length) this.saveNow().then(() => Promise.all(drop.map(j => this.#deleteFiles(j))), () => { for (const j of drop) this.#jobs.set(j.id, j); });
  }

  async #deleteFiles(job) {
    const names = new Set([finalName(job.id), coverName(job.id)]);
    for (const name of await readdir(this.#files).catch(() => [])) if (name.startsWith(job.id + '.')) names.add(name);
    for (const name of names) await unlink(join(this.#files, name)).catch(() => {});
  }

  #pump() {
    while (!this.#closing && this.#running < concurrency && this.#queue.length) {
      const id = this.#queue.shift();
      const job = this.#jobs.get(id);
      if (!job || job.status !== 'queued' || this.#active.has(id)) continue;
      this.#running++;
      this.#active.add(id);
      const run = this.#run(job).finally(() => { this.#running--; this.#active.delete(id); this.#runs.delete(run); this.#pump(); });
      this.#runs.add(run);
    }
  }

  async #run(job) {
    const abort = new AbortController();
    const { signal } = abort;
    this.#aborts.set(job.id, abort);
    const log = text => console.log(`[${job.id}] ${text}`);
    const live = () => this.#jobs.get(job.id) === job && !signal.aborted;
    const finalPath = join(this.#files, finalName(job.id));
    const temps = [];
    try {
      job.status = 'parsing';
      this.#save();
      const preset = job.presetPlan;
      job.presetPlan = null;
      const plan = preset ?? await extract(job.input, this.#cookies, { log, signal });
      if (!live()) return;
      Object.assign(job, { title: plan.title, author: plan.author, sourceId: plan.id, notes: plan.notes, platform: plan.platform, kind: plan.kind });
      if (job.maxSeconds && plan.kind === 'video' && plan.duration > job.maxSeconds) {
        job.tooLong = plan.duration;
        throw new UserError(`视频 ${Math.floor(plan.duration / 60)} 分 ${plan.duration % 60} 秒，超过 ${Math.round(job.maxSeconds / 60)} 分钟，按设置不下`);
      }
      job.status = 'downloading';
      // 封面（拿不到不要紧）
      if (plan.cover) {
        await fetchToFile([{ url: plan.cover }], join(this.#files, coverName(job.id)), { referer: plan.referer, signal, minBytes: 64, maxBytes: 20 * 1024 ** 2 })
          .then(() => { job.cover = coverName(job.id); }, () => {});
      }
      if (plan.kind === 'images') return await this.#runImages(job, plan, { signal, log, live, temps });
      const sizes = plan.parts.map(() => ({ done: 0, total: 0 }));
      const report = () => {
        const done = sizes.reduce((s, x) => s + x.done, 0), total = sizes.every(x => x.total) ? sizes.reduce((s, x) => s + x.total, 0) : 0;
        job.progress = { done, total };
      };
      const files = [], labels = [];
      for (const [i, part] of plan.parts.entries()) {
        const path = join(this.#files, `${job.id}.part${i}.${extOf[part.kind]}`);
        temps.push(path);
        const used = await fetchToFile(part.sources, path, {
          referer: plan.referer, signal, log,
          onProgress: (done, total) => { sizes[i] = { done, total }; report(); },
        });
        if (part.kind !== 'audio') labels.push(used.label);
        files.push(path);
      }
      if (!live()) return;
      if (files.length === 2) {
        job.status = 'merging';
        const first = await probe(files[0], { signal });
        await merge(files[0], files[1], finalPath, { hevc: first?.hevc, signal });
      } else {
        await rename(files[0], finalPath);
      }
      const meta = await probe(finalPath, { signal });
      if (!meta?.width) throw new Error('下下来的文件读不出画面');
      const { size } = await stat(finalPath);
      if (!live()) return;
      Object.assign(job, { status: 'done', finished: Date.now(), file: { name: finalName(job.id), size }, meta, quality: labels[0] ?? null, progress: null });
      // 记录写不进去也不删已经校验过的成品：内存里照样算下好了，过一会儿再写（复审第 2 条）
      await this.saveNow().catch(error => { console.error(`[${job.id}] 下好了但记录没写进去，稍后重写`, error.message); this.#save(); });
      log(`完成 ${meta.width}x${meta.height} ${meta.codec} ${(size / 1048576).toFixed(1)}MB`);
    } catch (error) {
      if (!live()) return;
      const message = error instanceof UserError ? error.message : '下载中断，点下面重试';
      if (!(error instanceof UserError)) console.error(`[${job.id}] 出错`, error.message);
      Object.assign(job, { status: 'failed', finished: Date.now(), error: message, progress: null });
      await this.saveNow().catch(() => {});
    } finally {
      this.#aborts.delete(job.id);
      for (const path of temps) await unlink(path).catch(() => {});
      await unlink(finalPath + '.merging.mp4').catch(() => {});
      // 没成功（失败、被删、服务在关）的成品不留
      if (this.#jobs.get(job.id)?.status !== 'done') {
        await unlink(finalPath).catch(() => {});
        for (const name of await readdir(this.#files).catch(() => [])) if (imageName(job.id).test(name)) await unlink(join(this.#files, name)).catch(() => {});
        if (!this.#jobs.has(job.id)) await this.#deleteFiles(job);
      }
    }
  }

  // 图文：一张一张下，认出真实格式再起名；实况照片的视频另存。有的没下成也保留下成的，写一句提示。
  async #runImages(job, plan, { signal, log, live, temps }) {
    const total = plan.images.length;
    const files = [];
    let failed = 0, doneBytes = 0, stopReason = null, liveFailed = 0;
    for (const [i, image] of plan.images.entries()) {
      const n = i + 1;
      job.progress = { done: i, total, unit: 'images' };
      const temp = join(this.#files, `${job.id}.part${n}.img`);
      temps.push(temp);
      try {
        const used = await fetchToFile(image.sources, temp, { referer: plan.referer, signal, log, minBytes: 64, maxBytes: 200 * 1024 ** 2 });
        const ext = imageExt[await sniffImage(temp)];
        if (!ext) throw new Error('下下来的不是图片');
        const name = `${job.id}.${n}.${ext}`;
        await rename(temp, join(this.#files, name));
        const meta = await imageSize(join(this.#files, name), { signal });
        const { size } = await stat(join(this.#files, name));
        doneBytes += size;
        files.push({ name, type: 'image', index: n, size, width: meta?.width ?? null, height: meta?.height ?? null, original: used.label === '原图' });
      } catch (error) {
        if (signal.aborted) throw error;
        // 磁盘快满这类：不再往下写，已经下好的保留
        if (error instanceof UserError) { stopReason = error.message; failed += total - i; break; }
        failed++;
        log(`第 ${n} 张没下成：${error.message}`);
        continue;
      }
      if (image.live?.length) {
        const name = `${job.id}.${n}.live.mp4`;
        await fetchToFile(image.live, join(this.#files, name), { referer: plan.referer, signal, log, maxBytes: 500 * 1024 ** 2 })
          .then(async () => { const { size } = await stat(join(this.#files, name)); doneBytes += size; files.push({ name, type: 'live', index: n, size }); },
            error => { if (signal.aborted || error instanceof UserError) throw error; liveFailed++; log(`第 ${n} 张的实况没下成`); })
          .catch(error => { if (signal.aborted) throw error; stopReason = error.message; });
        if (stopReason) { failed += total - n; break; }
      }
    }
    if (!live()) return;
    if (!files.some(f => f.type === 'image')) throw stopReason ? new UserError(stopReason) : new Error('一张图都没下下来');
    const images = files.filter(f => f.type === 'image');
    const best = images.reduce((a, b) => ((b.width ?? 0) * (b.height ?? 0) > (a.width ?? 0) * (a.height ?? 0) ? b : a));
    const notes = [...(job.notes ?? [])];
    if (failed) notes.push(`${failed} 张没下下来${stopReason ? `（${stopReason}）` : ''}，可以删掉这条重新下`);
    if (liveFailed) notes.push(`${liveFailed} 张实况照片只下到了图，视频没下下来`);
    if (images.some(f => !f.original)) notes.push('有的图拿不到原图，下的是网页上的图');
    Object.assign(job, {
      status: 'done', finished: Date.now(), files, file: null, notes, progress: null,
      meta: { width: best.width, height: best.height, count: images.length, lives: files.length - images.length },
      quality: images.every(f => f.original) ? '原图' : null,
    });
    await this.saveNow().catch(error => { console.error(`[${job.id}] 下好了但记录没写进去，稍后重写`, error.message); this.#save(); });
    log(`完成 图文 ${images.length} 张${files.length - images.length ? `，实况 ${files.length - images.length} 段` : ''}，${(doneBytes / 1048576).toFixed(1)}MB`);
  }

  // 进度这类小变化：攒 200 毫秒写一次
  #save() {
    this.#dirty = true;
    if (this.#saveTimer) return;
    this.#saveTimer = setTimeout(() => { this.#saveTimer = null; this.saveNow().catch(error => console.error('jobs.json 写不进去', error.message)); }, 200);
  }

  // 排队写盘，返回写完的 Promise（写失败会抛出来）
  saveNow() {
    clearTimeout(this.#saveTimer);
    this.#saveTimer = null;
    this.#dirty = false;
    const snapshot = JSON.stringify([...this.#jobs.values()], (k, v) => (k === 'presetPlan' ? undefined : v));
    const run = this.#saving.then(() => atomicWrite(join(this.#dir, 'jobs.json'), snapshot));
    this.#saving = run.catch(() => {});
    return run;
  }
}

// 给页面看的（不带内部的地址）
function publicView(job) {
  return {
    id: job.id, platform: job.platform, status: job.status, created: job.created, finished: job.finished ?? null,
    title: job.title, author: job.author, notes: job.notes ?? [], error: job.error ?? null, progress: job.progress,
    input: job.input, cover: !!job.cover, size: job.phone ? job.size ?? null : job.kind === 'images' ? (job.files ?? []).reduce((s, f) => s + (f.size ?? 0), 0) : job.file?.size ?? null,
    phone: !!job.phone, phoneSaved: !!job.phoneSaved || !!job.archived, archived: job.archived ?? null,
    kind: job.kind ?? 'video', files: job.kind === 'images' ? (job.files ?? []).map(f => ({ type: f.type, index: f.index, size: f.size, width: f.width, height: f.height, ext: f.name.split('.').slice(2).join('.') })) : null, meta: job.meta ?? null, quality: job.quality ?? null,
    filename: job.status === 'done' ? downloadName(job) : null, watch: job.watch ?? null,
  };
}

export function downloadName(job) {
  const base = [job.title, job.author].filter(Boolean).join(' - ')
    .replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
  return `${cut(base, 80) || job.id}.mp4`;
}
