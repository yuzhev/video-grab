// 关注主页：定时看作者主页，有新视频就自动加到下载队列（本人 2026-12-05：「输入一个抖音号/小红书号/哔哩哔哩mid，
// 然后监控这个主页，一旦有新视频发布就自动下载」；抖音、小红书用小号的 Cookie）。
// - 刚加时把主页上已有的都记成「看过了」，不下；之后新出现的才下。B 站有发布时间，比关注时间晚的照样下。
// - 每个主页约 30 分钟看一次（随机错开 ±5 分钟），所有主页排队一个一个看，免得用小号刷太勤被平台限制。
// - 连续出错时间隔加倍，最长 4 小时；成功一次恢复。
// - 暂停时不查也不下；继续后第一次检查会把暂停期间发的补上。
// - 记录在 data/watches.json。
//
// 不漏、不重复（审查第 4 轮第 1–3 条）：
// - 所有对关注记录的改动都排进同一条队列（#mutate）：读最新状态 → 改 → 写盘成功 → 才换掉内存里的。
//   查主页（要等网络）放在队列外面，查完进队列时再看这个关注还在不在、有没有暂停。
// - 查到的新作品先记进这个关注的「待下载」清单（pending）并写盘，同时记成看过；
//   之后一条条交给下载队列，下载任务写盘成功了才从清单里划掉。队列满了、一次超过 5 条的，留在清单里下次接着来，
//   作品掉出主页第一页也不会丢。
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWrite } from './files.mjs';
import { identifyProfile, listProfile } from './listing.mjs';
import { UserError } from './platforms.mjs';
import { douyinMaxSeconds } from './douyin-likes.mjs';

const intervalMs = 30 * 60_000;
const jitterMs = 5 * 60_000;
const maxBackoffMs = 4 * 3600_000;
const maxWatches = 30;
const maxSeen = 300;
const maxPending = 50;
const maxNewPerRound = 5;          // 一次最多交给下载队列 5 条；剩下的留在待下载清单里
const manualGapMs = 2 * 60_000;    // 「现在查」两分钟内只算一次
// 北京时间晚上 10 点到第二天早上 8 点不查（本人 12-05：这段时间大部分人都在睡觉，不会更新作品）。「现在查」照样能点。
const quietFrom = 22, quietTo = 8;
export function beijingHour(at = Date.now()) {
  return Number(new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', hour: 'numeric', hourCycle: 'h23' }).format(at));
}
export function quietNow(at = Date.now()) {
  const h = beijingHour(at);
  return h >= quietFrom || h < quietTo;
}
// 安静时段结束的时间（北京早上 8 点，往后随机错开 0～20 分钟，几个主页不一起查）
export function quietEnd(at = Date.now()) {
  let t = at;
  while (quietNow(t)) t += 5 * 60_000;
  return t + Math.random() * 20 * 60_000;
}

const idPattern = { bilibili: /^BV[0-9A-Za-z]{10}$/, douyin: /^\d{8,25}$/, xhs: /^[0-9a-f]{24}$/, weibo: /^[0-9A-Za-z]{9}$/, x: /^\d{5,25}$/ };

export class Watches {
  #path; #list = []; #cookies; #jobs; #listFn; #timer = null; #stopped = false;
  #checkQueue = Promise.resolve();   // 查主页一个一个来
  #inflight = new Map();             // 主页 id -> 正在排队或正在查的那次（查完才删，期间再点只是等它）
  #checking = null;
  #mutations = Promise.resolve();    // 改记录一个一个来
  #abort = new AbortController();

  constructor(dataDir, cookies, jobs, { listFn = listProfile } = {}) {
    this.#listFn = listFn;
    this.#path = join(dataDir, 'watches.json');
    this.#cookies = cookies;
    this.#jobs = jobs;
  }

  async load() {
    try {
      const saved = JSON.parse(await readFile(this.#path, 'utf8'));
      if (Array.isArray(saved)) this.#list = saved.filter(w => /^[a-z0-9]{10}$/.test(w?.id ?? '')).map(w => ({ ...w, pending: Array.isArray(w.pending) ? w.pending : [] }));
    } catch (error) {
      if (error.code !== 'ENOENT') console.error('watches.json 读不了，先不监控：', error.message);
    }
    return this;
  }

  get view() {
    return this.#list.map(w => ({
      id: w.id, platform: w.platform, name: w.name, input: w.input, created: w.created, paused: !!w.paused,
      lastCheck: w.lastCheck ?? null, lastOk: w.lastOk ?? null, nextCheck: w.paused ? null : w.nextCheck ?? null,
      error: w.error ?? null, downloaded: w.downloaded ?? 0, waiting: w.pending?.length ?? 0,
      checking: this.#checking === w.id, ready: !!w.baseline,
    }));
  }

  start() {
    this.#stopped = false;
    const tick = () => {
      if (this.#stopped) return;
      this.#runDue().finally(() => { if (!this.#stopped) this.#timer = setTimeout(tick, 60_000); });
    };
    this.#timer = setTimeout(tick, 5_000);
  }

  // 关服务：不再查，正在查的主页直接取消（不等平台慢慢回），只等已经开始的写盘（审查第 4 轮第 4 条）
  async stop() {
    this.#stopped = true;
    clearTimeout(this.#timer);
    this.#abort.abort(new Error('服务在关'));
    await this.#mutations.catch(() => {});
  }

  // 改记录：edit 拿到最新列表的副本，返回 false 表示不用改；写盘成功才换掉内存里的
  #mutate(edit) {
    const run = this.#mutations.then(async () => {
      const next = structuredClone(this.#list);
      const result = await edit(next);
      if (result === false) return result;
      await atomicWrite(this.#path, JSON.stringify(next));
      this.#list = next;
      return result;
    });
    this.#mutations = run.catch(() => {});
    return run;
  }

  async add(text) {
    if (this.#stopped) throw new UserError('服务正在重启，稍等几秒再试');
    const { platform, target } = await identifyProfile(text);
    // B 站、微博不用登录也能看最新的；抖音、小红书要 Cookie
    if (['douyin', 'xhs', 'x'].includes(platform) && !this.#cookies.pairs(platform).length) {
      throw new UserError(`${{ douyin: '抖音', xhs: '小红书', x: 'X' }[platform]}要先在设置里贴小号的 Cookie 才能关注`);
    }
    const id = randomBytes(8).toString('base64url').toLowerCase().replace(/[^a-z0-9]/g, 'x').slice(0, 10);
    await this.#mutate(list => {
      // 上限和重复在队列里判断，同时加很多个也不会超、不会互相覆盖
      if (list.length >= maxWatches) throw new UserError(`最多关注 ${maxWatches} 个主页`);
      if (list.some(w => w.platform === platform && w.target === target)) throw new UserError('这个主页已经在关注了');
      list.push({
        id, platform, target, input: String(text).trim().slice(0, 300), name: null, created: Date.now(),
        seen: [], pending: [], baseline: false, downloaded: 0, nextCheck: Date.now(), failures: 0,
      });
    });
    // 马上看一次（记下已有的作品，顺便拿到名字）
    this.check(id).catch(() => {});
    return id;
  }

  async remove(id) {
    return this.#mutate(list => {
      const at = list.findIndex(w => w.id === id);
      if (at < 0) return false;
      list.splice(at, 1);
      return true;
    }).then(r => r === true);
  }

  async setPaused(id, paused) {
    return this.#mutate(list => {
      const w = list.find(x => x.id === id);
      if (!w) return false;
      w.paused = !!paused;
      if (!paused) w.nextCheck = Date.now();
      return true;
    }).then(r => r === true);
  }

  // 返回 'ok' | 'missing' | 'paused' | 'too-soon'
  requestCheck(id) {
    const w = this.#list.find(x => x.id === id);
    if (!w) return 'missing';
    if (w.paused) return 'paused';
    if (!this.#inflight.has(id) && w.lastCheck && Date.now() - w.lastCheck < manualGapMs) return 'too-soon';
    this.check(id, { manual: true }).catch(() => {});
    return 'ok';
  }

  // 排一次检查；这个主页已经在排或正在查，就等那一次
  check(id, { manual = false } = {}) {
    if (this.#inflight.has(id)) return this.#inflight.get(id);
    const run = this.#checkQueue.then(() => this.#checkOne(id, { manual }))
      .finally(() => { this.#inflight.delete(id); });
    this.#inflight.set(id, run);
    this.#checkQueue = run.catch(() => {});
    return run;
  }

  async #runDue() {
    const now = Date.now();
    if (quietNow(now)) return;   // 北京时间夜里不查
    for (const w of [...this.#list]) {
      if (this.#stopped) return;
      if (w.paused) continue;
      if ((w.nextCheck ?? 0) <= now) await this.check(w.id).catch(() => {});
      else if (w.pending?.length) await this.#drain(w.id).catch(() => {});   // 上次没交出去的接着交
    }
  }

  async #checkOne(id, { manual = false } = {}) {
    const w = this.#list.find(x => x.id === id);
    if (!w || this.#stopped || (w.paused && w.baseline)) return;
    // 执行时再看一次间隔：手动点的两分钟内只查一次
    if (manual && w.lastCheck && Date.now() - w.lastCheck < manualGapMs) return;
    this.#checking = id;
    let listed = null, failure = null;
    try {
      listed = await this.#listFn(w.platform, w.target, this.#cookies, { signal: this.#abort.signal });
    } catch (error) {
      failure = error;
    } finally {
      this.#checking = null;
    }
    if (this.#stopped) return;
    await this.#mutate(list => {
      const cur = list.find(x => x.id === id);
      if (!cur) return false;                          // 查的时候被删了
      if (failure) {
        const failures = (cur.failures ?? 0) + 1;
        Object.assign(cur, {
          lastCheck: Date.now(), failures, nextCheck: (t => (quietNow(t) ? quietEnd(t) : t))(Date.now() + Math.min(intervalMs * 2 ** (failures - 1), maxBackoffMs)),
          error: failure instanceof UserError ? failure.message : '这次没查成，稍后再试',
        });
        if (!(failure instanceof UserError)) console.error(`[关注 ${cur.id}] 出错`, failure.message);
        return;
      }
      if (cur.paused && cur.baseline) return false;   // 查的时候被暂停了：这次的结果不用
      // 编号格式不对的丢掉，同一批里重复的只留一个
      const pattern = idPattern[cur.platform];
      const items = [...new Map(listed.items.filter(i => pattern.test(i.id)).map(i => [i.id, i])).values()];
      if (listed.name) cur.name = listed.name;
      const seen = new Set(cur.seen);
      const pendingIds = new Set(cur.pending.map(p => p.id));
      const fresh = items.filter(i => !seen.has(i.id) && !pendingIds.has(i.id));
      const take = [];
      for (const i of fresh) {
        if (!cur.baseline) {
          // 第一次：已有的都算看过；B 站有发布时间，比关注时间晚的（等第一次查的空档里发的）照样下
          if (i.time && i.time > cur.created) take.push(i);
        } else if (i.time ? i.time > cur.created : !i.pinned) {
          // 有发布时间的，比关注时间还早的不算新（翻出来的老视频）；没有时间的，置顶的不算新
          take.push(i);
        }
      }
      cur.baseline = true;
      cur.pending = [...cur.pending, ...take.reverse().map(i => ({ id: i.id, url: i.url, found: Date.now() }))].slice(-maxPending);
      cur.seen = [...new Set([...fresh.map(i => i.id), ...cur.seen])].slice(0, maxSeen);
      const next = Date.now() + intervalMs + (Math.random() * 2 - 1) * jitterMs;
      Object.assign(cur, { lastCheck: Date.now(), lastOk: Date.now(), error: null, failures: 0, nextCheck: quietNow(next) ? quietEnd(next) : next });
      if (take.length) console.log(`[关注 ${cur.id}] ${cur.name} 发了 ${take.length} 条新的`);
    }).catch(error => console.error('watches.json 写不进去', error.message));
    await this.#drain(id).catch(error => console.error(`[关注 ${id}] 交给下载队列时出错`, error.message));
  }

  // 把待下载清单交给下载队列：每条等下载任务写盘成功了，再从清单里划掉
  async #drain(id) {
    const w = this.#list.find(x => x.id === id);
    if (!w || w.paused || this.#stopped || !w.pending?.length) return;
    let handed = 0;
    for (const item of [...w.pending]) {
      if (handed >= maxNewPerRound || this.#stopped) break;
      const current = this.#list.find(x => x.id === id);
      if (!current || current.paused) break;
      // 本人 12-05：抖音自动下载的超过 5 分钟不下
      const result = await this.#jobs.addAndSave(item.url, { watch: { id, name: current.name }, key: `${current.platform}:${item.id}`, maxSeconds: current.platform === 'douyin' ? douyinMaxSeconds : null });
      if (result.error) { console.warn(`[关注 ${id}] ${item.id} 这次没交出去，下次再试：${result.error}`); break; }
      handed++;
      await this.#mutate(list => {
        const cur = list.find(x => x.id === id);
        if (!cur) return false;
        cur.pending = cur.pending.filter(p => p.id !== item.id);
        if (result.job) cur.downloaded = (cur.downloaded ?? 0) + 1;
      });
      if (result.job) console.log(`[关注 ${id}] 开始下：${item.id}`);
    }
  }
}
