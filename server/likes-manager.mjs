// 每个小红书账号一套点赞清理（data/likes-<账号>.json；账号 1 沿用原来的 data/likes.json），
// 每 10 分钟看一次有没有到了「每天自动看一眼」的账号。同时只让一个账号跑，免得同一台 Mac 同时用几个号刷小红书。
import { rename, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { LikesCleaner } from './likes.mjs';

// 取消点赞的「轮次」：同一时间只有一个账号在取消点赞，别的排队
export class UnlikeGate {
  #holder = null; #queue = [];
  constructor(names) { this.names = names; }
  async acquire(signal, onWait = () => {}) {
    const me = {};
    if (this.#holder) {
      onWait(this.names(this.#holder.id));
      await new Promise((done, fail) => {
        this.#queue.push({ me, done });
        signal?.addEventListener('abort', () => { this.#queue = this.#queue.filter(q => q.me !== me); fail(signal.reason); }, { once: true });
      });
    }
    this.#holder = me;
    return () => { if (this.#holder !== me) return; this.#holder = null; const next = this.#queue.shift(); if (next) { this.#holder = next.me; next.done(); } };
  }
}

export class LikesManager {
  #dataDir; #accounts; #jobs; #cleaners = new Map(); #timer = null; #queued = new Set(); #gate;
  constructor(dataDir, accounts, jobs) {
    this.#dataDir = dataDir; this.#accounts = accounts; this.#jobs = jobs;
    this.#gate = new UnlikeGate(() => '另一个账号');
  }

  async load() {
    for (const id of this.#accounts.ids) await this.#cleaner(id);
    this.#timer = setInterval(() => this.#tick().catch(error => console.error('[点赞清理] 自动检查出错', error.message)), 15_000);
    this.#timer.unref?.();
    return this;
  }

  async #cleaner(id) {
    if (this.#cleaners.has(id)) return this.#cleaners.get(id);
    const file = id === 'legacy01' ? 'likes.json' : `likes-${id}.json`;
    const cleaner = await new LikesCleaner(this.#dataDir, this.#accounts.cookiesOf(id), this.#jobs, { file, unlikeGate: this.#gate }).load();
    this.#cleaners.set(id, cleaner);
    return cleaner;
  }

  get view() {
    // 清理进度里的 account 是小红书那边的（userId），这里用网站的账号（id 是网站给的）
    return this.#accounts.view.map(a => { const v = this.#cleaners.get(a.id)?.view ?? { status: 'idle', total: 0 }; return { ...v, queued: this.#queued.has(a.id), xhsUser: v.account ?? null, account: { ...a, name: v.account?.name ?? a.name } }; });
  }

  get busyId() { return [...this.#cleaners].find(([, c]) => c.view.running)?.[0] ?? null; }
  // 正在读列表或下载的账号（同一时间只让一个账号下载；本人 12-05：一个号下载完了另一个号就可以开始下载）
  get downloadingId() { return [...this.#cleaners].find(([, c]) => c.view.running && !c.view.downloadsDone)?.[0] ?? null; }

  async start(id) {
    if (!this.#accounts.get(id)) return 'missing';
    const cleaner = await this.#cleaner(id);
    if (cleaner.view.running) return 'running';
    const other = this.downloadingId;
    if (other && other !== id) { this.#queued.add(id); return 'queued'; }   // 等那个号下载完自动开始
    this.#queued.delete(id);
    return cleaner.start({ resume: true }) ? 'ok' : 'running';
  }
  async stop(id) { this.#queued.delete(id); return this.#cleaners.get(id)?.stop() ?? false; }
  async setAuto(id, on) { const c = await this.#cleaner(id); await c.setAuto(on); return true; }

  async added(id) { await this.#cleaner(id); }
  async removed(id) {
    const c = this.#cleaners.get(id);
    if (c) { await c.stop('账号删掉了'); this.#cleaners.delete(id); }
    // 进度文件留着改个名，不直接删
    const file = join(this.#dataDir, id === 'legacy01' ? 'likes.json' : `likes-${id}.json`);
    if (await stat(file).catch(() => null)) await rename(file, file + `.removed-${Date.now()}`).catch(() => {});
  }

  async #tick() {
    // 排队的账号：前一个下载做完了就开始
    for (const id of [...this.#queued]) {
      if (this.downloadingId) break;
      if (await this.start(id) !== 'queued') console.log(`[点赞清理] 前一个账号下载完了，开始：${this.#accounts.get(id)?.name ?? id}`);
    }
    if (this.downloadingId || (Date.now() - (this.lastAutoCheck ?? 0) < 10 * 60_000)) return;
    this.lastAutoCheck = Date.now();
    for (const [id, c] of this.#cleaners) {
      if (c.autoDue && !this.downloadingId) { console.log(`[点赞清理] 每天自动看一眼：${this.#accounts.get(id)?.name ?? id}`); c.startAuto(); return; }
    }
  }

  async shutdown() {
    clearInterval(this.#timer);
    await Promise.all([...this.#cleaners.values()].map(c => c.shutdown().catch(() => {})));
  }
}
