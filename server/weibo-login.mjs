// 微博扫码登录（本人 12-06：关注的主页、下载整个主页都要能用微博；微博不登录只给作者最新 10 条，翻页要登录）。
// 无头浏览器打开微博登录页（默认就是「扫描二维码登录」），把二维码截成图给网页显示；
// 本人用微博 App 扫码确认后拿到 SUB，把这个浏览器里微博的 Cookie 存进设置的「微博」一栏（只存这台 Mac 上，接口不回内容）。
import { randomBytes } from 'node:crypto';
import { withPage } from './browser.mjs';
import { UserError } from './platforms.mjs';

const timeoutMs = 4 * 60_000;
const loginUrl = 'https://passport.weibo.com/sso/signin?entry=miniblog&source=miniblog&url=https%3A%2F%2Fweibo.com%2F';

async function qrImage(src) {
  let u;
  try { u = new URL(src, 'https://passport.weibo.com/'); } catch { return null; }
  if (u.protocol !== 'https:' || u.hostname !== 'v2.qr.weibo.cn') return null;
  try {
    const r = await fetch(u, { signal: AbortSignal.timeout(10_000) });
    const type = r.headers.get('content-type') ?? '';
    if (!r.ok || !type.startsWith('image/')) return null;
    const buf = Buffer.from(await r.arrayBuffer());
    return buf.length < 500_000 ? `data:${type.split(';')[0]};base64,${buf.toString('base64')}` : null;
  } catch { return null; }
}

export class WeiboLogin {
  #cookies; #session = null;
  constructor(cookies) { this.#cookies = cookies; }

  start() {
    if (this.#session && !['done', 'expired', 'error', 'cancelled'].includes(this.#session.status)) return this.#session.id;
    const session = { id: randomBytes(8).toString('hex'), status: 'starting', qr: null, account: null, error: null, abort: new AbortController(), started: Date.now() };
    this.#session = session;
    this.#run(session).catch(error => {
      if (session.status === 'cancelled') return;
      Object.assign(session, { status: 'error', error: error instanceof UserError ? error.message : '微博登录页打不开，稍后再试' });
      if (!(error instanceof UserError)) console.error('[微博扫码登录] 出错', error.message);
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
      await page.goto(loginUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      const qr = page.locator('img[src*="qr.weibo.cn"]').first();
      const deadline = Date.now() + timeoutMs;
      let lastSrc = '';
      while (Date.now() < deadline) {
        if (session.abort.signal.aborted) return;
        // 二维码是远程图片，无头浏览器不加载图片（省流量）：换了就由网站自己去取这张图（只认微博的二维码地址）
        // （12-06：原来用截图，图片没加载，网页一直停在「正在打开微博登录页…」）
        const src = await qr.getAttribute('src', { timeout: 500 }).catch(() => null);
        if (src && src !== lastSrc) {
          const img = await qrImage(src);
          if (img) { lastSrc = src; Object.assign(session, { qr: img, status: 'waiting' }); }
        }
        const cookies = await page.context().cookies();
        if (cookies.some(c => c.name === 'SUB' && c.value && /(^|\.)weibo\.com$/.test(c.domain.replace(/^\./, '')))) {
          await page.waitForTimeout(2000);
          const all = (await page.context().cookies()).filter(c => /(^|\.)weibo\.com$/.test(c.domain.replace(/^\./, '')));
          const pairs = [...new Map(all.map(c => [c.name, { name: c.name, value: c.value }])).values()];
          await this.#cookies.set('weibo', pairs);
          console.log('[微博扫码登录] 登上了');
          Object.assign(session, { status: 'done', qr: null, account: { name: '微博' } });
          return;
        }
        await page.waitForTimeout(1500);
      }
      session.status = 'expired';
    }, { signal: session.abort.signal, timeoutMs: timeoutMs + 60_000 });
  }
}
