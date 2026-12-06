// 抖音扫码登录（本人 12-05：发二维码过去时已经过期——抖音的码大约 1 分钟换一张；改成放在网站上实时跟着换）。
// 无头浏览器打开抖音首页 → 点右上角「登录」→ 取登录框里的二维码给网页；本人扫码确认后拿到 sessionid，
// 把这个浏览器里抖音的 Cookie 存进设置的「抖音」一栏（只存这台 Mac 上，接口不回内容）。
import { randomBytes } from 'node:crypto';
import { withPage } from './browser.mjs';
import { UserError } from './platforms.mjs';

const timeoutMs = 4 * 60_000;
const qrSelectors = ['#web-login-container img[src^="data:image"]', '.web-login-scan-code__content img', '[class*="scan-code"] img', 'img[src^="data:image/png"]'];

export class DouyinLogin {
  #cookies; #session = null;
  constructor(cookies) { this.#cookies = cookies; }

  start() {
    if (this.#session && !['done', 'expired', 'error', 'cancelled'].includes(this.#session.status)) return this.#session.id;
    const session = { id: randomBytes(8).toString('hex'), status: 'starting', qr: null, account: null, error: null, abort: new AbortController(), started: Date.now() };
    this.#session = session;
    this.#run(session).catch(error => {
      if (session.status === 'cancelled') return;
      Object.assign(session, { status: 'error', error: error instanceof UserError ? error.message : '抖音登录页打不开，稍后再试' });
      if (!(error instanceof UserError)) console.error('[抖音扫码登录] 出错', error.message);
    });
    return session.id;
  }

  view(id) {
    const s = this.#session;
    if (!s || s.id !== id) return null;
    return { status: s.status, qr: s.qr, account: s.account, error: s.error, expiresAt: s.started + timeoutMs };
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
      await page.goto('https://www.douyin.com/', { waitUntil: 'domcontentloaded', timeout: 30_000 });
      await page.waitForTimeout(4000);
      // 右上角红色「登录」按钮
      await page.locator('button:has-text("登录")').last().click({ timeout: 10_000 }).catch(() => page.mouse.click(1380, 28));
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (session.abort.signal.aborted) return;
        for (const sel of qrSelectors) {
          const src = await page.locator(sel).first().getAttribute('src', { timeout: 500 }).catch(() => null);
          if (src?.startsWith('data:image/')) { Object.assign(session, { qr: src, status: 'waiting' }); break; }
        }
        const context = page.context();
        const cookies = await context.cookies();
        if (cookies.some(c => c.name === 'sessionid' && c.value)) {
          const value = cookies.filter(c => /(^|\.)douyin\.com$/.test(c.domain.replace(/^\./, ''))).map(c => `${c.name}=${c.value}`).join('; ');
          const pairs = value.split('; ').map(p => { const at = p.indexOf('='); return { name: p.slice(0, at), value: p.slice(at + 1) }; }).filter(p => p.name);
          await this.#cookies.set('douyin', pairs);
          console.log('[抖音扫码登录] 登上了');
          Object.assign(session, { status: 'done', qr: null, account: { name: '抖音' } });
          return;
        }
        await page.waitForTimeout(1500);
      }
      session.status = 'expired';
    }, { signal: session.abort.signal, timeoutMs: timeoutMs + 60_000 });
  }
}
