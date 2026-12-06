// 小红书「点赞」清理的整个流程（本人 2026-12-05 要的）：
//   1. 读出自己点过赞的全部笔记；
//   2. 一条一条：交给下载队列 → 等它下完、文件校验过（任务状态 done）→ 取消这一条的点赞；
//      下失败的保留点赞，记下原因；
//   3. 每取消一条随机等 8～15 秒，每 30 条歇 3～5 分钟；取消点赞被小红书拒了就整个停下，免得账号被判异常。
// 进度存在 data/likes.json，服务重启后自动接着跑；网页上能随时停、再开始。
import { copyFile, mkdir, readFile, rename, stat, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { atomicWrite } from './files.mjs';
import { UserError } from './platforms.mjs';
import { listLiked, noteUrl, unlike } from './xhs-likes.mjs';

// 12-05 按 8～15 秒、每 30 条歇 3～5 分钟跑，两次被小红书要求安全验证，改慢
const waitBetween = () => 20_000 + Math.random() * 20_000;
const restEvery = 20;
const restFor = () => 5 * 60_000 + Math.random() * 3 * 60_000;
const jobTimeoutMs = 40 * 60_000;
const downloadWorkers = 8;

export class LikesCleaner {
  #saveRoot; #path; #cookies; #jobs; #state = { status: 'idle', items: [] }; #abort = null; #running = null; #saving = Promise.resolve();

  #listFn; #unlikeFn; #pace; #autoResume;
  #gate;
  constructor(dataDir, cookies, jobs, { saveRoot = join(homedir(), 'Downloads'), listFn = listLiked, unlikeFn = unlike, pace = true, file = 'likes.json', autoResume = true, unlikeGate = null } = {}) {
    this.#listFn = listFn; this.#unlikeFn = unlikeFn; this.#pace = pace; this.#autoResume = autoResume; this.#gate = unlikeGate;
    this.#saveRoot = saveRoot;
    this.#path = join(dataDir, file);
    this.#cookies = cookies;
    this.#jobs = jobs;
  }

  async load() {
    try {
      const saved = JSON.parse(await readFile(this.#path, 'utf8'));
      if (saved && Array.isArray(saved.items)) this.#state = saved;
    } catch (error) {
      if (error.code !== 'ENOENT') console.error('likes.json 读不了：', error.message);
    }
    // 上次关服务时还在跑：接着跑
    if (this.#autoResume && ['listing', 'running', 'resting'].includes(this.#state.status)) setTimeout(() => this.start({ resume: true }), 10_000).unref?.();
    return this;
  }

  get view() {
    const s = this.#state;
    const count = state => s.items.filter(i => i.state === state).length;
    return {
      status: s.status, account: s.account ?? null, total: s.items.length, message: s.message ?? null,
      unliked: count('unliked'), failed: count('failed'), waiting: s.items.filter(i => ['pending', 'downloading', 'downloaded'].includes(i.state)).length,
      saveDir: s.account ? this.saveDir : null, downloaded: count('downloaded'), downloadingTitle: s.downloading ?? null, current: s.current ?? null, nextAt: s.nextAt ?? null, startedAt: s.startedAt ?? null, finishedAt: s.finishedAt ?? null, listed: s.listed ?? null,
      failures: s.items.filter(i => i.state === 'failed').slice(-20).map(i => ({ id: i.id, title: i.title, error: i.error })),
      // 下载做完了（读完列表、没有在等下载的）：别的账号可以开始下载了
      downloadsDone: s.status !== 'listing' && !s.items.some(i => i.state === 'pending' || i.state === 'downloading'),
      waitingTurn: s.waitingTurn ?? null,
      auto: s.auto !== false, nextAuto: s.nextAuto ?? null, lastAuto: s.lastAuto ?? null, running: !!this.#running,
    };
  }

  // 每天自动看一眼（本人 12-05：「当现在这批做完后，每天自动看一眼，有没有新的点赞，如果有的话再自动下载自动取消」）
  get autoDue() {
    const s = this.#state;
    return s.auto !== false && !this.#running && ['done', 'stopped'].includes(s.status) && (s.nextAuto ?? Infinity) <= Date.now();
  }
  async setAuto(on) {
    this.#state.auto = !!on;
    if (on && !this.#state.nextAuto && this.#state.status === 'done') this.#state.nextAuto = nextDay();
    await this.#save();
  }
  startAuto() {
    this.#state.lastAuto = Date.now();
    this.#state.nextAuto = nextDay();   // 先排好下一次：这次中途停了也是明天再试
    return this.start({ resume: false });
  }

  // 开始（或从上次停下的地方接着来）。返回 false 表示已经在跑
  start({ resume = false } = {}) {
    if (this.#running) return false;
    this.#abort = new AbortController();
    this.#running = this.#run(this.#abort.signal, resume).catch(error => {
      Object.assign(this.#state, { status: 'stopped', message: error instanceof UserError ? error.message : '出错停下了，可以再点开始接着来', current: null, nextAt: null });
      if (this.#state.auto !== false && this.#state.lastAuto && !this.#state.nextAuto) this.#state.nextAuto = nextDay();
      if (!(error instanceof UserError) && !this.#abort?.signal.aborted) console.error('[点赞清理] 出错', error);
      return this.#save();
    }).finally(() => { this.#running = null; });
    return true;
  }

  async stop(reason = '已停下，点「开始」会从停下的地方接着来') {
    if (!this.#running) return false;
    this.#abort.abort(new UserError(reason));
    await this.#running.catch(() => {});
    Object.assign(this.#state, { status: 'stopped', message: reason, current: null, nextAt: null });
    await this.#save();
    return true;
  }

  // 关服务：停下但记成「还在跑」，重启后接着来
  async shutdown() {
    if (!this.#running) return;
    const status = this.#state.status;
    this.#abort.abort(new UserError('服务在重启'));
    await this.#running.catch(() => {});
    Object.assign(this.#state, { status: status === 'resting' ? 'running' : status, message: null });
    await this.#save();
  }

  async #run(signal, resume) {
    const s = this.#state;
    // 第一次、或者上次已经全部做完：重新读一遍点赞列表；其余情况用上次读到的接着做
    if (!resume || !s.items.length || s.status === 'listing') {
      Object.assign(s, { status: 'listing', message: null, startedAt: Date.now(), finishedAt: null, listed: 0 });
      await this.#save();
      const { me, notes } = await this.#listFn(this.#cookies, { signal, onProgress: n => { s.listed = n; } });
      const old = new Map(s.items.map(i => [i.id, i]));
      s.account = me;
      // 以前处理过的保留状态（取消过的不再管；以前失败的再试一次）
      s.items = notes.map(n => {
        const prev = old.get(n.id);
        return prev && prev.state !== 'failed' ? { ...prev, token: n.token } : { ...n, state: 'pending', error: null };
      });
      s.listed = notes.length;
      console.log(`[点赞清理] ${me.name} 点过赞的有 ${notes.length} 条`);
    }
    await this.#sweepCopies().catch(error => console.warn('[点赞清理] 清以前的另存时出错', error.message));
    // 以前没下成的（多半是撞上了安全验证），这次重新排回去
    for (const i of s.items) if (i.state === 'failed') Object.assign(i, { state: 'pending', error: null });
    Object.assign(s, { status: 'running', message: null });
    await this.#save();
    // 下载和取消点赞分开跑（本人 12-05：「下载不需要间隔，取消点赞要间隔」）：
    // - 下载：两条同时下，不停顿，一路往前；
    // - 取消点赞：按顺序跟在后面，只取消已经下好、另存到 Mac 的；每条之间按节奏等。
    // 任何一边要整个停下（安全验证、取消被拒），另一边也停。
    const inner = new AbortController();
    const both = AbortSignal.any([signal, inner.signal]);
    const fail = error => { if (!inner.signal.aborted) inner.abort(error); throw error; };
    s.current = null;
    let next = 0;
    const downloader = async () => {
      for (;;) {
        if (both.aborted) throw both.reason;
        const item = s.items.slice(next).find(i => i.state === 'pending' || i.state === 'downloading');
        if (!item) return;
        next = s.items.indexOf(item) + 1;
        item.state = 'downloading';
        s.downloading = item.title || item.id;
        await this.#save();
        const done = await this.#download(item, both);
        if (!done.ok && /安全验证/.test(done.error ?? '')) {
          Object.assign(item, { state: 'pending', error: null });
          fail(new UserError('小红书要求做安全验证，先停下了。用电脑浏览器登这个号打开小红书做完验证，过一阵再点「接着来」'));
        }
        if (!done.ok) { Object.assign(item, { state: 'failed', error: done.error }); await this.#save(); continue; }
        // 网站上的文件会删：取消点赞前先另存一份到 Mac 的固定文件夹，这份不会自动删
        try {
          item.copies = await this.#keepCopy(done.jobId);
        } catch (error) {
          Object.assign(item, { state: 'failed', error: '下好了，但存到 Mac 文件夹时出错（' + error.message + '），没取消点赞' });
          await this.#save();
          continue;
        }
        Object.assign(item, { state: 'downloaded', jobId: done.jobId, error: null });
        await this.#save();
      }
    };
    const unliker = async () => {
      let sinceRest = 0;
      // 取消点赞一次只让一个账号做（几个号同时在小红书上动作容易被盯上）：轮到再开始
      let release = () => {};
      if (this.#gate) {
        release = await this.#gate.acquire(both, other => { s.waitingTurn = other; });
        s.waitingTurn = null;
      }
      try {
      for (const item of s.items) {
        // 等这一条下完（或者下失败）
        while (['pending', 'downloading'].includes(item.state)) {
          if (both.aborted) throw both.reason;
          await sleep(this.#pace ? 1_000 : 5, both);
        }
        if (both.aborted) throw both.reason;
        if (item.state !== 'downloaded') continue;
        s.current = { id: item.id, title: item.title, step: 'unlike' };
        let result;
        try {
          result = await this.#unlikeFn(this.#cookies, item, { signal: both });
        } catch (error) {
          if (both.aborted) throw both.reason;
          if (error instanceof UserError && /没打开/.test(error.message)) {
            Object.assign(item, { state: 'failed', error: '下好了，但笔记打不开，没能取消点赞' });
            await this.#save();
            continue;
          }
          fail(new UserError(`取消点赞没成功，先停下了：${error.message}。过一阵再点「接着来」`));
        }
        Object.assign(item, { state: 'unliked', unlikedAt: Date.now(), error: null });
        await this.#dropCopy(item);
        console.log(`[点赞清理] ${result === 'already' ? '已经不是点赞状态' : '取消了点赞'}：${item.id} ${item.title}`);
        sinceRest++;
        const rest = sinceRest >= restEvery;
        if (rest) sinceRest = 0;
        const wait = !this.#pace ? 0 : rest ? restFor() : waitBetween();
        Object.assign(s, { status: rest ? 'resting' : 'running', nextAt: Date.now() + wait, current: null });
        await this.#save();
        await sleep(wait, both);
        Object.assign(s, { status: 'running', nextAt: null });
      }
      } finally { release(); s.waitingTurn = null; }
    };
    try {
      await Promise.all([...Array.from({ length: downloadWorkers }, downloader), unliker()]);
    } catch (error) {
      // 停下时，正在下载的那几条退回「待下载」
      for (const i of s.items) if (i.state === 'downloading') i.state = 'pending';
      s.downloading = null;
      throw inner.signal.aborted && inner.signal.reason instanceof UserError ? inner.signal.reason : error;
    }
    s.downloading = null;
    if (s.auto !== false) s.nextAuto = nextDay();
    Object.assign(s, { status: 'done', current: null, nextAt: null, finishedAt: Date.now(),
      message: s.items.some(i => i.state === 'failed') ? '做完了，有几条没下成，保留了点赞' : '全部做完了' });
    await this.#save();
  }

  get saveDir() {
    const who = String(this.#state.account?.name ?? '账号').replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ').trim() || '账号';
    return join(this.#saveRoot, `小红书点赞-${who}`);
  }

  // 取消点赞后删掉 Mac 上另存的那份（本人 12-05：「取消点赞后记得把 mac 上另存的删了」）。
  // 只有这条在别处还有一份时才删：已经存进手机相册，或者网站下载记录里文件还在。都没有就留着，免得丢。
  async #dropCopy(item) {
    const job = item.jobId ? this.#jobs.get(item.jobId) : null;
    const elsewhere = job && (job.phoneSaved || this.#jobs.filesOf(job).length > 0);
    if (!elsewhere) return;
    const names = item.copies ?? this.#jobs.filesOf(job, { anyway: true }).map(f => f.name);
    let removed = 0;
    for (const name of names) {
      if (!name || name.includes('/') || name.startsWith('.')) continue;
      if (await unlink(join(this.saveDir, name)).then(() => true, () => false)) removed++;
    }
    if (removed) item.copies = [];
  }

  // 以前取消过点赞、另存还在的：一起清掉（同样要别处还有一份）
  async #sweepCopies() {
    for (const item of this.#state.items) {
      if (item.state === 'unliked' && (item.copies === undefined || item.copies.length)) {
        // 旧记录没记另存的文件名：按网站上的文件名推（存进手机后网站不给文件名了，先存下来）
        if (item.copies === undefined) {
          const job = item.jobId ? this.#jobs.get(item.jobId) : null;
          const names = job ? this.#jobs.filesOf(job, { anyway: true }).map(f => f.name) : [];
          if (names.length) item.copies = names;
        }
        await this.#dropCopy(item);
      }
    }
    await this.#save();
  }

  async #keepCopy(jobId) {
    const job = this.#jobs.get(jobId);
    const files = this.#jobs.filesOf(job);
    if (!files.length) throw new Error('找不到下好的文件');
    const dir = this.saveDir;
    await mkdir(dir, { recursive: true });
    for (const f of files) {
      const target = join(dir, f.name);
      const have = await stat(target).catch(() => null);
      const src = await stat(f.path);
      if (have && have.size === src.size) continue;   // 以前存过了
      const temporary = target + '.copying';
      await copyFile(f.path, temporary);
      if ((await stat(temporary)).size !== src.size) { await unlink(temporary).catch(() => {}); throw new Error('复制出来大小不对'); }
      await rename(temporary, target);
    }
    return files.map(f => f.name);
  }

  // 交给下载队列并等它出结果
  async #download(item, signal) {
    const key = `xhs:${item.id}`;
    const added = await this.#jobs.addAndSave(noteUrl(item), { watch: { id: 'likes', name: '小红书点赞' }, key });
    if (added.error) {
      // 队列满了这类：过一会儿再试一次
      await sleep(30_000, signal);
      const again = await this.#jobs.addAndSave(noteUrl(item), { watch: { id: 'likes', name: '小红书点赞' }, key });
      if (again.error) return { ok: false, error: '没能加进下载队列：' + again.error };
    }
    const started = Date.now();
    for (;;) {
      if (signal.aborted) throw signal.reason;
      const job = this.#jobs.findByKey(key);
      if (!job) return { ok: false, error: '下载任务不见了（被删了）' };
      if (job.status === 'done') return { ok: true, jobId: job.id };
      if (job.status === 'failed') return { ok: false, error: job.error ?? '没下成' };
      if (Date.now() - started > jobTimeoutMs) return { ok: false, error: '下载太久没完成' };
      await sleep(this.#pace ? 2_000 : 5, signal);
    }
  }

  #save() {
    const snapshot = JSON.stringify(this.#state);
    const run = this.#saving.then(() => atomicWrite(this.#path, snapshot));
    this.#saving = run.catch(error => console.error('likes.json 写不进去', error.message));
    return run.catch(() => {});
  }
}

// 明天这个时候前后（错开 ±1 小时，不每天同一分钟去查）
function nextDay() { return Date.now() + 24 * 3600_000 + (Math.random() * 2 - 1) * 3600_000; }

function sleep(ms, signal) {
  return new Promise((done, fail) => {
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); fail(signal.reason); }, { once: true });
  });
}
