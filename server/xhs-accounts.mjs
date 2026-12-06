// 小红书账号（本人 2026-12-05：「小红书取消点赞能不止一个账号，账号 1、账号 2……；
// 登录不要再手动去找 cookie，直接把登录二维码显示在 app 上，扫了就能登录自助填 cookie」）。
// - 账号存在 data/xhs-accounts.json（0600），只存登录 Cookie 和昵称、小红书号，接口只回昵称这些，不回 Cookie。
// - 扫码登录：无头浏览器打开小红书网页版登录框的「二维码」页，把二维码图片给网页显示；
//   本人用小红书 App 扫完、确认后，网页版会登上，这时把这个浏览器里的 Cookie 存成一个账号。
// - 以前设置里贴的那份小红书 Cookie 第一次启动时自动变成账号 1。
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { withPage } from './browser.mjs';
import { atomicWrite } from './files.mjs';
import { UserError } from './platforms.mjs';

const sensitive = /^(web_session|a1|id_token|webId|gid)$/i;
const loginTimeoutMs = 4 * 60_000;

export class XhsAccounts {
  #path; #list = []; #queue = Promise.resolve();

  constructor(dataDir) { this.#path = join(dataDir, 'xhs-accounts.json'); }

  async load(legacyCookies) {
    try {
      const saved = JSON.parse(await readFile(this.#path, 'utf8'));
      if (Array.isArray(saved)) this.#list = saved.filter(a => /^[a-z0-9]{8}$/.test(a?.id ?? '') && Array.isArray(a.pairs));
    } catch (error) {
      if (error.code !== 'ENOENT') console.error('xhs-accounts.json 读不了：', error.message);
    }
    // 以前贴在设置里的小红书 Cookie：变成账号 1（名字等读点赞列表时补上）
    if (!this.#list.length && legacyCookies?.pairs('xhs').length) {
      this.#list.push({ id: 'legacy01', name: '账号 1', redId: null, userId: null, pairs: legacyCookies.pairs('xhs'), addedAt: Date.now(), via: '设置里贴的 Cookie' });
      await this.#write(this.#list);
    }
    return this;
  }

  get view() { return this.#list.map(a => ({ id: a.id, name: a.name, redId: a.redId, addedAt: a.addedAt, via: a.via ?? '扫码登录' })); }
  get ids() { return this.#list.map(a => a.id); }
  get(id) { return this.#list.find(a => a.id === id) ?? null; }

  // 给点赞清理用：只有这个账号的 Cookie，长得和 CookieStore 一样
  cookiesOf(id) {
    const self = this;
    const pairs = () => self.get(id)?.pairs ?? [];
    return {
      pairs: platform => (platform === 'xhs' ? pairs() : []),
      header: platform => (platform === 'xhs' ? pairs().map(p => `${p.name}=${p.value}`).join('; ') : ''),
      forBrowser: (platform, domain = '.rednote.com') => (platform === 'xhs' ? pairs() : []).map(p => ({ name: p.name, value: p.value, domain, path: '/', secure: true, sameSite: 'Lax', httpOnly: sensitive.test(p.name) })),
    };
  }

  // 扫码登录成功：同一个小红书账号（userId 一样）就更新，不然新加一个
  async upsert({ userId, name, redId, pairs }) {
    return this.#change(list => {
      const old = list.find(a => a.userId === userId);
      if (old) { Object.assign(old, { name, redId, pairs, updatedAt: Date.now(), via: '扫码登录' }); return old.id; }
      const id = randomBytes(6).toString('base64url').toLowerCase().replace(/[^a-z0-9]/g, 'x').slice(0, 8);
      list.push({ id, userId, name, redId, pairs, addedAt: Date.now(), via: '扫码登录' });
      return id;
    });
  }

  async rename(id, info) { return this.#change(list => { const a = list.find(x => x.id === id); if (a) Object.assign(a, info); return !!a; }); }

  async remove(id) { return this.#change(list => { const at = list.findIndex(a => a.id === id); if (at >= 0) list.splice(at, 1); return at >= 0; }); }

  #change(edit) {
    const run = this.#queue.then(async () => {
      const next = structuredClone(this.#list);
      const result = edit(next);
      await this.#write(next);
      this.#list = next;
      return result;
    });
    this.#queue = run.catch(() => {});
    return run;
  }

  #write(list) { return atomicWrite(this.#path, JSON.stringify(list)); }
}

// ---------- 扫码登录 ----------
// 同时只开一个登录；网页每 2 秒来问一次进度：{ status: 'starting'|'waiting'|'done'|'expired'|'error', qr, account, error }
export class XhsLogin {
  #accounts; #session = null;
  constructor(accounts) { this.#accounts = accounts; }

  start() {
    if (this.#session && !['done', 'expired', 'error', 'cancelled'].includes(this.#session.status)) return this.#session.id;
    const session = { id: randomBytes(8).toString('hex'), status: 'starting', qr: null, account: null, error: null, abort: new AbortController(), started: Date.now() };
    this.#session = session;
    this.#run(session).catch(error => {
      if (session.status === 'cancelled') return;
      Object.assign(session, { status: 'error', error: error instanceof UserError ? error.message : '登录页打不开，稍后再试' });
      if (!(error instanceof UserError)) console.error('[小红书扫码登录] 出错', error.message);
    });
    return session.id;
  }

  view(id) {
    const s = this.#session;
    if (!s || s.id !== id) return null;
    return { status: s.status, qr: s.qr, account: s.account, error: s.error, expiresAt: s.started + loginTimeoutMs };
  }

  cancel(id) {
    const s = this.#session;
    if (!s || s.id !== id) return false;
    s.status = 'cancelled';
    s.abort.abort(new UserError('取消了'));
    return true;
  }

  async #run(session) {
    await withPage([], async page => {
      let me = null;
      page.on('response', async r => {
        if (!r.url().includes('/api/sns/web/v2/user/me')) return;
        try { const j = await r.json(); const d = j?.data; if (d?.user_id && !d.guest) me = { userId: d.user_id, name: d.nickname, redId: d.red_id }; } catch {}
      });
      await page.goto('https://www.rednote.com/explore', { waitUntil: 'domcontentloaded', timeout: 30_000 });
      // 登录框：先点「使用手机号或扫码登录」，再切到「二维码」
      await page.getByText('使用手机号或扫码登录').click({ timeout: 20_000 }).catch(() => {});
      await page.getByText('二维码', { exact: true }).click({ timeout: 10_000 }).catch(() => {});
      const deadline = Date.now() + loginTimeoutMs;
      let sawQr = false, reloaded = false;
      while (Date.now() < deadline) {
        if (session.abort.signal.aborted) return;
        // 二维码过期会自己换新的：每次都取最新的那张
        const qr = await page.evaluate(() => document.querySelector('.qrcode-img')?.src ?? null).catch(() => null);
        if (qr?.startsWith('data:image/')) { sawQr = true; Object.assign(session, { qr, status: 'waiting' }); }
        if (me) break;
        // 扫完确认后网页会离开登录页；没自己刷新的话刷新一次，让它问「我是谁」
        // （只在看到过二维码、二维码又没了、也不在登录页时才算；12-05 曾在二维码出来前就刷新，一直循环）
        const left = sawQr && !qr && !/\/login/.test(page.url());
        if (left && !reloaded) { reloaded = true; await page.goto('https://www.rednote.com/explore', { waitUntil: 'domcontentloaded' }).catch(() => {}); }
        await page.waitForTimeout(2_000);
      }
      if (!me) { session.status = 'expired'; return; }
      const cookies = (await page.context().cookies()).filter(c => /(^|\.)(rednote|xiaohongshu)\.com$/.test(c.domain.replace(/^\./, '')));
      const pairs = [...new Map(cookies.map(c => [c.name, { name: c.name, value: c.value }])).values()];
      if (!pairs.some(p => p.name === 'web_session')) throw new UserError('登上了，但没拿到登录信息，再试一次');
      const id = await this.#accounts.upsert({ ...me, pairs });
      console.log(`[小红书扫码登录] 登上了：${me.name}`);
      Object.assign(session, { status: 'done', qr: null, account: { id, name: me.name, redId: me.redId } });
    }, { signal: session.abort.signal, timeoutMs: loginTimeoutMs + 60_000 });
  }
}
