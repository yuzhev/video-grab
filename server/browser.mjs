// 抖音、B 站的视频信息是页面自己用脚本去取的，服务器上开一个看不见的浏览器打开视频页，读页面取回来的那份。
// 浏览器共用一个，闲 3 分钟自动关。每次一个独立的上下文（各带各平台的 Cookie）。
// - 同时最多开 2 个页面（下载解析和 B 站 Cookie 检查一起算），每次最多 60 秒，到点强制关掉。
// - 页面发往本机、局域网、Tailscale 网段、.local 之类地址的请求一律拦掉（审查第 1 轮第 3 条）。
import { isIP } from 'node:net';
import { chromium } from 'playwright-core';
import { UserError, desktopUA, mobileUA } from './platforms.mjs';

const maxPages = 2;
const pageTimeoutMs = 60_000;

let browser = null;
let users = 0;
let idleTimer = null;
let launching = null;
let active = 0;
const waiting = [];

async function get() {
  clearTimeout(idleTimer);
  if (browser?.isConnected()) return browser;
  launching ??= chromium.launch({ headless: true }).then(b => {
    browser = b;
    b.on('disconnected', () => { if (browser === b) browser = null; });
    return b;
  }).finally(() => { launching = null; });
  return launching;
}

// 是不是内网、本机这类不该让外面网页碰的地址
export function internalHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.ts.net') || host.endsWith('.internal') || !host.includes('.') && !isIP(host)) return true;
  if (isIP(host) === 4) {
    const [a, b] = host.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
  }
  if (isIP(host) === 6) {
    return host === '::' || host === '::1' || /^f[cd]/.test(host) || /^fe[89ab]/.test(host) || host.startsWith('::ffff:') || host.startsWith('ff');
  }
  return false;
}

async function slot() {
  if (active < maxPages) { active++; return; }
  await new Promise(done => waiting.push(done));
}
function release() {
  const next = waiting.shift();
  if (next) next(); else active--;
}

export async function withPage(cookies, task, { mobile = false, signal, timeoutMs = pageTimeoutMs } = {}) {
  if (signal?.aborted) throw signal.reason;
  await slot();
  users++;
  let context, timer;
  try {
    const b = await get();
    context = await b.newContext({
      locale: 'zh-CN', timezoneId: 'Asia/Shanghai', serviceWorkers: 'block',
      ...(mobile ? { userAgent: mobileUA, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } : { userAgent: desktopUA, viewport: { width: 1440, height: 900 } }),
    });
    if (cookies.length) await context.addCookies(cookies);
    await context.route('**/*', route => {
      const request = route.request();
      let url;
      try { url = new URL(request.url()); } catch { return route.abort(); }
      if (!['https:', 'http:', 'data:', 'blob:'].includes(url.protocol)) return route.abort();
      if ((url.protocol === 'https:' || url.protocol === 'http:') && internalHost(url.hostname)) return route.abort('blockedbyclient');
      // 不加载图片、字体，快一点
      if (['image', 'font'].includes(request.resourceType())) return route.abort();
      return route.continue();
    });
    const page = await context.newPage();
    const timeout = new Promise((_, fail) => {
      timer = setTimeout(() => fail(new UserError('平台页面太久没打开，稍后再试')), timeoutMs);
      // 关服务、删除任务时立刻放弃，不等平台慢慢回
      signal?.addEventListener('abort', () => fail(signal.reason), { once: true });
    });
    return await Promise.race([task(page), timeout]);
  } finally {
    clearTimeout(timer);
    await context?.close().catch(() => {});
    release();
    if (--users === 0) {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => { if (users === 0) browser?.close().catch(() => {}); }, 180_000);
      idleTimer.unref?.();
    }
  }
}

export async function closeBrowser() {
  clearTimeout(idleTimer);
  await browser?.close().catch(() => {});
}
