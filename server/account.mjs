// 登录账号：照出图进度网站（~/comfy-progress/server/settings.mjs）的做法，去掉了背景图。
// - 本人在网页「设置」里自己设用户名和密码（密码不经过 Claude），只存 scrypt 哈希，文件权限 0600。
// - 口令照样能登录（忘了密码时的退路），也能代替旧密码在设置里重设。
// - 15 分钟里错 5 次锁 15 分钟；在 NAS 反向代理后面看不到真实来源地址，只能整体锁。口令登录不受这把锁影响。
import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { atomicWrite } from './files.mjs';

const scrypt = promisify(scryptCallback);
const hashParams = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const failWindowMs = 15 * 60_000;
const lockMs = 15 * 60_000;
const maxFails = 5;

export function checkUsername(value) {
  return typeof value === 'string' && value.trim().length >= 1 && value.trim().length <= 32 && !/[\x00-\x1f\x7f]/.test(value);
}
export function checkPassword(value) {
  return typeof value === 'string' && value.length >= 8 && value.length <= 128;
}

export class Account {
  available = false;
  account = null;
  broken = false;
  #fails = [];
  #pending = 0;
  #lockedUntil = 0;
  #queue = Promise.resolve();
  #dir;

  constructor(dataDir, { now = Date.now } = {}) {
    this.#dir = dataDir;
    this.now = now;
  }

  async load() {
    try {
      await mkdir(this.#dir, { recursive: true, mode: 0o700 });
      await chmod(this.#dir, 0o700);
      let text = null;
      try { text = await readFile(join(this.#dir, 'account.json'), 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (text !== null) {
        try {
          const value = JSON.parse(text);
          if (validAccount(value)) this.account = value; else this.broken = true;
        } catch { this.broken = true; }
      }
      this.available = true;
    } catch (error) {
      this.available = false;
      console.warn('data/ 用不了，账号功能先关掉：', error.code ?? error.message);
    }
    return this;
  }

  get hasAccount() { return !!this.account || this.broken; }

  get view() {
    return {
      available: this.available,
      account: this.account ? { username: this.account.username } : this.broken ? { username: null, broken: true } : null,
    };
  }

  async set({ username, password, currentPassword, viaKey = false }) {
    return this.#exclusive(async () => {
      if (!this.available) return 'unavailable';
      if (!checkUsername(username)) return 'invalid';
      const keepPassword = !!this.account && (password === undefined || password === '');
      if (!keepPassword && !checkPassword(password)) return 'invalid';
      if (this.account && !viaKey) {
        const slot = this.#reserve();
        if (!slot.slot) return slot;
        let ok = false;
        try { ok = await this.#matches(this.account, currentPassword); } finally { this.#settle(ok); }
        if (!ok) return 'wrong';
      }
      const salt = keepPassword ? this.account.salt : randomBytes(16).toString('base64');
      const hash = keepPassword ? this.account.hash : (await scrypt(password, salt, 32, hashParams)).toString('base64');
      const account = { username: username.trim(), salt, hash, updatedAt: new Date(this.now()).toISOString() };
      await atomicWrite(join(this.#dir, 'account.json'), JSON.stringify(account));
      this.account = account;
      this.broken = false;
      return 'ok';
    });
  }

  // 'ok' | 'wrong' | 'none' | 'broken' | 'unavailable' | { lockedSeconds } | { busy }
  async login(username, password) {
    if (!this.available) return 'unavailable';
    if (this.broken) return 'broken';
    const account = this.account;
    if (!account) return 'none';
    const slot = this.#reserve();
    if (!slot.slot) return slot;
    let ok = false;
    let passOk = false, userOk = false;
    try {
      passOk = await this.#matches(account, password);
      // 用户名不分大小写、不管首尾空格（手机键盘常自动把第一个字母变大写）
      userOk = typeof username === 'string' && username.trim().toLowerCase() === account.username.toLowerCase();
      ok = passOk && userOk;
    } finally { this.#settle(ok); }
    if (!ok) console.warn(`[登录] 没登上：${userOk ? '用户名对，密码不对' : passOk ? '密码对，用户名不对' : '用户名和密码都不对'}`);
    return ok ? 'ok' : 'wrong';
  }

  #reserve() {
    const now = this.now();
    if (now < this.#lockedUntil) return { lockedSeconds: Math.ceil((this.#lockedUntil - now) / 1000) };
    this.#fails = this.#fails.filter(at => at > now - failWindowMs);
    if (this.#fails.length + this.#pending >= maxFails) return { busy: true };
    this.#pending++;
    return { slot: true };
  }

  #settle(ok) {
    this.#pending--;
    if (ok) { this.#fails = []; return; }
    const now = this.now();
    this.#fails.push(now);
    this.#fails = this.#fails.filter(at => at > now - failWindowMs);
    if (this.#fails.length >= maxFails) this.#lockedUntil = now + lockMs;
  }

  async #matches(account, password) {
    if (typeof password !== 'string' || password.length > 128) password = '';
    const actual = await scrypt(password, account.salt, 32, hashParams);
    const expected = Buffer.from(account.hash, 'base64');
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  #exclusive(task) {
    const run = this.#queue.then(task, task);
    this.#queue = run.catch(() => {});
    return run;
  }
}

function validAccount(account) {
  if (!checkUsername(account?.username) || typeof account.salt !== 'string' || typeof account.hash !== 'string') return false;
  const exact = (text, size) => { const raw = Buffer.from(text, 'base64'); return raw.length === size && raw.toString('base64') === text; };
  return exact(account.salt, 16) && exact(account.hash, 32);
}
