import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { open, readFile, realpath, stat } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { extname, join, sep } from 'node:path';
import { authFor, localRequest, readJson, sameSiteRequest } from './auth.mjs';
import { withPage } from './browser.mjs';
import { parseCookie, platforms } from './cookies.mjs';
import { downloadName } from './jobs.mjs';
import { sendZip, zipBusy, zipLimit } from './zip.mjs';
import { UserError, desktopUA, findLink, identify } from './platforms.mjs';
import { extract } from './extract.mjs';

const staticTypes = new Map([
  ['.html', 'text/html; charset=utf-8'], ['.js', 'text/javascript; charset=utf-8'], ['.css', 'text/css; charset=utf-8'],
  ['.png', 'image/png'], ['.svg', 'image/svg+xml'], ['.webmanifest', 'application/manifest+json'],
]);
const mimeOf = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', heic: 'image/heic', avif: 'image/avif', mp4: 'video/mp4' };
// 给手机的下载计划：每一份文件有几个备选地址，下载时带上这些请求头（B 站不带 Range 回 567）
function phonePlan(plan) {
  // 只有 B 站带 Range：iPhone 后台下载收到 206 会在最后一步报「无法创建文件」（-3000）把文件扔掉（12-06 抖音一直转圈就是这个）
  const headers = { 'User-Agent': desktopUA, Referer: plan.referer, Origin: new URL(plan.referer).origin, ...(plan.platform === 'bilibili' ? { Range: 'bytes=0-' } : {}) };
  const urls = list => list.map(s => s.url);
  return {
    platform: plan.platform, id: plan.id, title: plan.title, author: plan.author, cover: plan.cover, referer: plan.referer,
    kind: plan.kind, notes: plan.notes ?? [], headers,
    parts: plan.kind === 'video' ? plan.parts.map(p => ({ kind: p.kind, urls: urls(p.sources), label: p.sources[0]?.label ?? '' })) : [],
    images: plan.kind === 'images' ? plan.images.map(i => ({ urls: urls(i.sources), live: urls(i.live ?? []), label: i.sources[0]?.label ?? '' })) : [],
  };
}

const clearCookie = 'vg_key=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0';

function json(response, status, body, headers = {}) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  // 兜底：残缺的字符（半个 emoji）换掉，iPhone 读到会整份报「格式不正确」
  response.end(JSON.stringify(body, (k, v) => (typeof v === 'string' ? v.toWellFormed() : v)));
}

async function openInside(path, base) {
  try {
    const real = await realpath(path);
    if (!real.startsWith(await realpath(base) + sep)) return null;
    const handle = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = await handle.stat();
    if (!stat.isFile()) { await handle.close(); return null; }
    return { handle, stat };
  } catch { return null; }
}

// 支持 Range：手机上播放、拖进度、存相册都要
async function sendFile(request, response, { handle, stat }, type, extra = {}) {
  try {
    const size = stat.size;
    let start = 0, end = size - 1, status = 200;
    const range = request.headers.range?.match(/^bytes=(\d*)-(\d*)$/);
    if (range && (range[1] || range[2])) {
      if (range[1]) { start = Number(range[1]); end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1; }
      else { start = Math.max(0, size - Number(range[2])); }
      if (start > end || start >= size) {
        response.writeHead(416, { 'Content-Range': `bytes */${size}` });
        return response.end();
      }
      status = 206;
    }
    response.writeHead(status, {
      'Content-Type': type, 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes',
      ...(status === 206 ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}), ...extra,
    });
    if (request.method === 'HEAD' || size === 0) return response.end();
    const stream = handle.createReadStream({ start, end, autoClose: false });
    await new Promise((done, fail) => { stream.on('error', fail); response.on('close', done); stream.pipe(response); });
  } finally {
    await handle.close().catch(() => {});
  }
}

const attachment = name => `attachment; filename="${name.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(name)}`;

// B 站 Cookie 贴好后看一眼：登上了没有、是不是大会员（决定能拿到多高的画质）
async function checkBilibili(cookies) {
  try {
    return await withPage(cookies, async page => {
      await page.goto('https://www.bilibili.com/', { waitUntil: 'domcontentloaded', timeout: 30_000 });
      const nav = await page.evaluate(async () => (await fetch('https://api.bilibili.com/x/web-interface/nav', { credentials: 'include' })).json());
      const d = nav?.data;
      if (!d?.isLogin) return { ok: false, text: '已失效或没复制全，请重新贴' };
      const vip = d.vipStatus === 1;
      return { ok: true, text: `${d.uname} · ${vip ? '大会员（最高 4K/8K）' : '普通号（最高 1080P）'}` };
    });
  } catch (error) {
    console.warn('B 站 Cookie 检查失败', error.message);
    return { ok: null, text: '存好了，没来得及检查能不能用' };
  }
}

// 这台 Mac 在局域网里的地址（App 和 Mac 在同一个 Wi-Fi 时直接从这里取文件，不绕 NAS；本人 12-05）
function lanUrls(port) {
  const out = [];
  for (const [name, list] of Object.entries(networkInterfaces())) {
    if (!/^en\d+$/.test(name)) continue;
    for (const a of list ?? []) {
      if (a.family === 'IPv4' && !a.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address)) out.push(`http://${a.address}:${port}`);
    }
  }
  return out;
}

export function createHandler({ root, key, authEnabled, account, cookies, jobs, watches = null, likes = null, xhsAccounts = null, xhsLogin = null, douyinLogin = null, weiboLogin = null, douyinLikes = null, batches = null }) {
  const auth = authFor(key, authEnabled);
  // 给 App 认「是不是同一台 Mac」用：从口令算出来的短编号（不是口令本身）
  const serverId = createHash('sha256').update('video-grab 局域网 ' + key).digest('hex').slice(0, 16);
  const web = join(root, 'web');
  return async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Frame-Options', 'DENY');
    response.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
    try {
      let target;
      try { target = new URL(request.url, 'http://x'); } catch { response.writeHead(400); return response.end(); }
      const { pathname, searchParams: params } = target;
      const segments = pathname.split('/').filter(Boolean).map(s => { try { return decodeURIComponent(s); } catch { return '\0'; } });
      if (segments.some(s => s === '..' || s === '.' || s.includes('\0') || s.includes('/') || s.includes('\\'))) { response.writeHead(400); return response.end(); }
      const { method } = request;
      if (auth.legacyCookie(request)) response.setHeader('Set-Cookie', auth.cookie);
      // 带口令的链接：发登录 Cookie，去掉口令再跳回来
      if ((method === 'GET' || method === 'HEAD') && auth.matches(params.get('k'))) {
        params.delete('k');
        const query = params.toString();
        response.writeHead(302, { 'Set-Cookie': auth.cookie, Location: pathname + (query ? '?' + query : ''), 'Cache-Control': 'no-store' });
        return response.end();
      }
      const [scope, route, id, action] = segments;

      // iPhone App 安装包（不签名，用全能签装）：放在 data/app/VideoGrab_no_sign.ipa，登录后才能下
      // App 用来看有没有新版本：{ build, size }
      if (scope === 'app' && route === 'version.json' && segments.length === 2 && method === 'GET') {
        if (!auth.allowed(request)) return json(response, 401, { error: '要登录' });
        try { return json(response, 200, JSON.parse(await readFile(join(jobs.filesDir, '..', 'app', 'version.json'), 'utf8'))); }
        catch { return json(response, 404, { error: '还没有安装包' }); }
      }
      if (scope === 'app' && route === 'VideoGrab_no_sign.ipa' && segments.length === 2) {
        if (!['GET', 'HEAD'].includes(method)) { response.writeHead(405, { Allow: 'GET, HEAD' }); return response.end(); }
        if (!auth.allowed(request)) { response.writeHead(401); return response.end(); }
        const appDir = join(jobs.filesDir, '..', 'app');
        const file = await openInside(join(appDir, 'VideoGrab_no_sign.ipa'), appDir);
        if (!file) { response.writeHead(404); return response.end(); }
        return await sendFile(request, response, file, 'application/octet-stream', { 'Cache-Control': 'no-store', 'Content-Disposition': attachment('VideoGrab_no_sign.ipa') });
      }
      // 下好的视频和封面
      if (scope === 'files' || scope === 'covers') {
        if (!['GET', 'HEAD'].includes(method)) { response.writeHead(405, { Allow: 'GET, HEAD' }); return response.end(); }
        if (!auth.allowed(request)) { response.writeHead(401); return response.end(); }
        const job = jobs.get(route ?? '');
        const extra = { 'Cache-Control': 'private, max-age=86400' };
        // 图文：/files/<id>/<第几个> 单个文件，/files/<id>/all 打包
        if (scope === 'files' && job?.status === 'done' && job.kind === 'images') {
          const list = job.files ?? [];
          const base = downloadName(job).replace(/\.mp4$/, '');
          if (id === 'all' && segments.length === 3) {
            if (request.method === 'HEAD') { response.writeHead(200, { 'Content-Type': 'application/zip' }); return response.end(); }
            if (zipBusy()) return json(response, 429, { error: '正在打别的包，稍等一会儿再点' });
            // 页面点「下载全部」前先问一句能不能打（缺文件、太大、正忙），能打再真下，免得下下来一个报错文件
            if (params.get('check') === '1') {
              let bytes = 0;
              for (const f of list) {
                const file = await openInside(join(jobs.filesDir, f.name), jobs.filesDir);
                if (!file) return json(response, 409, { error: `有文件找不到了（第 ${f.index} 张），打不了完整的包` });
                bytes += file.stat.size;
                await file.handle.close();
              }
              if (bytes > zipLimit) return json(response, 413, { error: '文件太大，没法打成一个包，请点开一张张存' });
              return json(response, 200, { ok: true });
            }
            const opened = [];
            try {
              for (const f of list) {
                const file = await openInside(join(jobs.filesDir, f.name), jobs.filesDir);
                if (!file) return json(response, 409, { error: `有文件找不到了（第 ${f.index} 张），打不了完整的包` });
                opened.push({ handle: file.handle, size: file.stat.size, name: `${base} ${String(f.index).padStart(2, '0')}${f.type === 'live' ? ' 实况' : ''}.${f.name.split('.').pop()}` });
              }
              if (!opened.length) { response.writeHead(404); return response.end(); }
              const sent = await sendZip(response, opened, { ...extra, 'Content-Disposition': attachment(`${base}.zip`) });
              if (sent === 'busy') return json(response, 429, { error: '正在打别的包，稍等一会儿再点' });
              if (sent === 'too-big') return json(response, 413, { error: '文件太大，没法打成一个包，请点开一张张存' });
              return;
            } catch (error) {
              if (!response.headersSent) throw error;
              return response.destroy();
            } finally {
              for (const o of opened) await o.handle.close().catch(() => {});
            }
          }
          // 单个文件按原来的序号找（第 3 张就是 3，第 3 张的实况是 3-live），重启后少了别的图也不会错位（审查第 4 轮第 9 条）
          const m = segments.length === 3 ? /^(\d{1,3})(-live)?$/.exec(id ?? '') : null;
          const pick = m ? list.find(f => f.index === Number(m[1]) && f.type === (m[2] ? 'live' : 'image')) : null;
          const file = pick && await openInside(join(jobs.filesDir, pick.name), jobs.filesDir);
          if (!file) { response.writeHead(404); return response.end(); }
          const ext = pick.name.split('.').pop();
          if (params.get('dl') === '1') extra['Content-Disposition'] = attachment(`${base} ${String(pick.index).padStart(2, '0')}.${ext}`);
          return await sendFile(request, response, file, mimeOf[ext] ?? 'application/octet-stream', extra);
        }
        if (segments.length !== 2) { response.writeHead(404); return response.end(); }
        const name = scope === 'files' ? (job?.status === 'done' ? job.file?.name : null) : job?.cover;
        const file = name && await openInside(join(jobs.filesDir, name), jobs.filesDir);
        if (!file) { response.writeHead(404); return response.end(); }
        if (scope === 'files' && params.get('dl') === '1') extra['Content-Disposition'] = attachment(downloadName(job));
        return await sendFile(request, response, file, scope === 'files' ? 'video/mp4' : 'image/jpeg', extra);
      }

      if (scope !== 'api') {
        if (method !== 'GET' && method !== 'HEAD') { response.writeHead(405, { Allow: 'GET, HEAD' }); return response.end(); }
        const path = segments.length ? join(web, ...segments) : join(web, 'index.html');
        const file = await openInside(path, web);
        if (!file) { response.writeHead(404); return response.end(); }
        return await sendFile(request, response, file, staticTypes.get(extname(path).toLowerCase()) ?? 'application/octet-stream', { 'Cache-Control': 'no-cache' });
      }

      if (route === 'login' && segments.length === 2 && method === 'POST') {
        const body = await readJson(request, 4096);
        if (typeof body?.key === 'string') {
          if (!auth.matches(body.key)) return json(response, 401, { error: '口令不对' });
          return json(response, 200, { ok: true }, { 'Set-Cookie': auth.cookie });
        }
        const result = await account.login(body?.username, body?.password);
        if (result === 'ok') return json(response, 200, { ok: true }, { 'Set-Cookie': auth.cookie });
        if (result?.busy) return json(response, 429, { error: '试得太快了，等几秒再试' }, { 'Retry-After': '5' });
        if (result?.lockedSeconds) return json(response, 429, { error: `密码错太多次了，${Math.ceil(result.lockedSeconds / 60)} 分钟后再试（现在也可以用口令登录）` });
        const why = { none: '还没设账号，先用口令登录', broken: '账号数据读不了，先用口令登录，再到设置里重设', unavailable: '账号功能暂时用不了，先用口令登录' }[result] ?? '用户名或密码不对';
        return json(response, result === 'unavailable' ? 503 : 401, { error: why });
      }
      // App 在局域网里试这台 Mac 连不连得上（不用登录，只回编号）
      if (route === 'ping' && segments.length === 2 && method === 'GET') return json(response, 200, { id: serverId });
      if (route === 'login-info' && segments.length === 2 && method === 'GET') {
        return json(response, 200, { account: account.available && account.hasAccount });
      }
      if (route === 'logout' && segments.length === 2 && method === 'POST') {
        if (!sameSiteRequest(request)) return json(response, 403, { error: '只能从本站页面操作' });
        return json(response, 200, { ok: true }, { 'Set-Cookie': clearCookie });
      }

      // 抖音喜欢：本机 Chrome 插件交来一页页读到的「喜欢」（本人 12-05：全部 5.5 万条都下）。
      // 只收本机、只收 Chrome 插件（带插件来源 + 专用请求头；网页跨站带自定义头要先过预检，本站不答应）
      const fromExtension = () => localRequest(request) && request.headers['x-video-grab-ext'] === '1' && /^chrome-extension:\/\/[a-p]{32}$/.test(request.headers.origin ?? '');
      // 整个主页下载：抖音作者主页由插件来领活、交回一页页（只收本机插件）
      if (route === 'batches' && id === 'import' && segments.length === 3 && method === 'POST' && batches) {
        if (!fromExtension()) return json(response, 403, { error: '只收本机 Chrome 插件交来的' });
        const body = await readJson(request, 4 * 1024 ** 2);
        if (!body || !Array.isArray(body.items ?? [])) return json(response, 400, { error: '格式不对' });
        return json(response, 200, await batches.importDouyin(body));
      }
      if (route === 'douyin-likes' && id === 'import' && segments.length === 3 && method === 'POST' && douyinLikes) {
        if (!fromExtension()) return json(response, 403, { error: '只收本机 Chrome 插件交来的' });
        const body = await readJson(request, 4 * 1024 ** 2);
        if (!body || !Array.isArray(body.items ?? [])) return json(response, 400, { error: '格式不对' });
        try { return json(response, 200, await douyinLikes.importItems(body)); }
        catch (error) { if (error instanceof UserError) return json(response, 409, { error: error.message }); throw error; }
      }

      if (!auth.allowed(request)) return json(response, 401, { error: '要登录' });
      if (method !== 'GET' && !sameSiteRequest(request)) return json(response, 403, { error: '只能从本站页面操作' });

      if (route === 'state' && segments.length === 2 && method === 'GET') {
        const ipa = await stat(join(jobs.filesDir, '..', 'app', 'VideoGrab_no_sign.ipa')).catch(() => null);
        return json(response, 200, { jobs: jobs.list, cookies: cookies.view, account: account.view, watches: watches?.view ?? [], likes: likes?.view ?? null, douyinLikes: douyinLikes?.view ?? null, batches: batches?.view ?? [], app: ipa ? { size: ipa.size, updated: ipa.mtimeMs } : null, lan: { id: serverId, urls: lanUrls(request.socket.localPort) } });
      }
      if (route === 'jobs' && segments.length === 2 && method === 'POST') {
        const body = await readJson(request, 8192);
        const result = jobs.add(body?.text);
        return result.error ? json(response, 400, { error: result.error }) : json(response, 200, result);
      }
      if (route === 'jobs' && segments.length === 3 && method === 'DELETE') {
        return (await jobs.remove(id)) ? json(response, 200, { ok: true }) : json(response, 404, { error: '没有这条' });
      }
      // App：这一条整个存进相册了，删 Mac 上的文件
      if (route === 'jobs' && segments.length === 4 && action === 'saved' && method === 'POST') {
        return (await jobs.markSaved(id)) ? json(response, 200, { ok: true }) : json(response, 404, { error: '没有这条' });
      }
      // App：手机自己下。这里只解析出原片在平台服务器上的地址和要带的请求头，不下载
      if (route === 'resolve' && segments.length === 2 && method === 'POST') {
        const body = await readJson(request, 8192);
        const url = findLink(body?.text);
        if (!url) return json(response, 400, { error: '没找到抖音、小红书、B 站或微博的链接' });
        try { identify(url); } catch (error) { return json(response, 400, { error: error.message }); }
        try {
          const plan = await extract(url, cookies, { log: text => console.log(`[手机解析] ${text}`) });
          return json(response, 200, { input: url, plan: phonePlan(plan) });
        } catch (error) {
          if (error instanceof UserError) return json(response, 400, { error: error.message });
          throw error;
        }
      }
      // App：手机直接下失败了，把原因记进日志（12-06 查手机上抖音地址一个个下完又失败）
      if (route === 'phone-log' && segments.length === 2 && method === 'POST') {
        const b = await readJson(request, 4096);
        const t = v => String(v ?? '').replace(/[\x00-\x1f]/g, ' ').slice(0, 160);
        console.log(`[手机下载失败] ${t(b?.platform)} ${t(b?.id)} 第 ${Number(b?.attempt) + 1 || '?'} 个地址 ${t(b?.host)}：状态 ${Number(b?.code) || 0}，类型 ${t(b?.type) || '无'}，收到 ${Number(b?.size) || 0} 字节${b?.error ? '，' + t(b.error) : ''}`);
        return json(response, 200, { ok: true });
      }
      // App：手机直接下好、存进相册了，记一条下载记录
      if (route === 'phone-done' && segments.length === 2 && method === 'POST') {
        const body = await readJson(request, 16 * 1024);
        if (!body || typeof body !== 'object') return json(response, 400, { error: '格式不对' });
        const job = await jobs.addPhoneRecord(body, { coverUrl: typeof body.cover === 'string' ? body.cover : null, referer: typeof body.referer === 'string' ? body.referer : undefined });
        return job ? json(response, 200, { ok: true, id: job.id }) : json(response, 503, { error: '服务正在重启' });
      }
      if (route === 'jobs' && segments.length === 4 && action === 'retry' && method === 'POST') {
        return jobs.retry(id) ? json(response, 200, { ok: true }) : json(response, 409, { error: '这条现在不能重试' });
      }
      // 小红书点赞清理（每个账号一套）：/api/likes/<账号>/start|stop|auto
      if (route === 'likes' && likes && segments.length === 4 && method === 'POST') {
        if (action === 'start') {
          const r = await likes.start(id);
          if (r === 'missing') return json(response, 404, { error: '没有这个账号' });
          if (r === 'queued') return json(response, 200, { likes: likes.view, queued: true });
          if (r === 'running') return json(response, 409, { error: '已经在跑了' });
          return json(response, 200, { likes: likes.view });
        }
        if (action === 'stop') { await likes.stop(id); return json(response, 200, { likes: likes.view }); }
        if (action === 'auto') { const body = await readJson(request, 256); await likes.setAuto(id, !!body?.on); return json(response, 200, { likes: likes.view }); }
      }
      // 小红书账号：删掉
      if (route === 'xhs-accounts' && xhsAccounts && segments.length === 3 && method === 'DELETE') {
        if (!xhsAccounts.get(id)) return json(response, 404, { error: '没有这个账号' });
        await likes?.removed(id);
        await xhsAccounts.remove(id);
        return json(response, 200, { likes: likes?.view ?? [] });
      }
      // 整个主页下载：新建 / 暂停 / 接着 / 重试没下成的 / 删记录（文件不删）
      if (route === 'batches' && batches) {
        try {
          if (segments.length === 2 && method === 'POST') {
            const body = await readJson(request, 4096);
            const newId = await batches.create({ text: body?.text, dest: body?.dest });
            return json(response, 200, { id: newId, batches: batches.view });
          }
          if (segments.length === 4 && method === 'POST' && ['pause', 'resume', 'retry'].includes(action)) {
            if (action === 'retry') await batches.retry(id); else await batches.pause(id, action === 'pause');
            return json(response, 200, { batches: batches.view });
          }
          if (segments.length === 3 && method === 'DELETE') { await batches.remove(id); return json(response, 200, { batches: batches.view }); }
        } catch (error) {
          if (error instanceof UserError) return json(response, 400, { error: error.message });
          throw error;
        }
      }
      // 抖音喜欢自动下载：开 / 关 / 现在查
      if (route === 'douyin-likes' && douyinLikes && segments.length === 3 && method === 'POST') {
        if (id === 'enable') { const body = await readJson(request, 256); await douyinLikes.setEnabled(!!body?.on); return json(response, 200, { douyinLikes: douyinLikes.view }); }
        if (id === 'check') { douyinLikes.checkNow(); return json(response, 200, { douyinLikes: douyinLikes.view }); }
      }
      // 抖音扫码登录：开始 / 问进度 / 取消（登上后存进设置的「抖音」一栏）
      // 微博扫码登录（12-06）：登上后存进设置的「微博」一栏
      if (route === 'weibo-login' && weiboLogin) {
        if (segments.length === 2 && method === 'POST') return json(response, 200, { id: weiboLogin.start() });
        if (segments.length === 3 && method === 'GET') { const v = weiboLogin.view(id); return v ? json(response, 200, v) : json(response, 404, { error: '这次登录已经结束了' }); }
        if (segments.length === 3 && method === 'DELETE') return json(response, 200, { ok: weiboLogin.cancel(id) });
      }
      if (route === 'douyin-login' && douyinLogin) {
        if (segments.length === 2 && method === 'POST') return json(response, 200, { id: douyinLogin.start() });
        if (segments.length === 3 && method === 'GET') { const v = douyinLogin.view(id); return v ? json(response, 200, v) : json(response, 404, { error: '这次登录已经结束了' }); }
        if (segments.length === 3 && method === 'DELETE') return json(response, 200, { ok: douyinLogin.cancel(id) });
      }
      // 小红书扫码登录：开始 / 问进度 / 取消
      if (route === 'xhs-login' && xhsLogin) {
        if (segments.length === 2 && method === 'POST') return json(response, 200, { id: xhsLogin.start() });
        if (segments.length === 3 && method === 'GET') {
          const v = xhsLogin.view(id);
          if (!v) return json(response, 404, { error: '这次登录已经结束了' });
          if (v.status === 'done' && v.account) await likes?.added(v.account.id);
          return json(response, 200, v);
        }
        if (segments.length === 3 && method === 'DELETE') return json(response, 200, { ok: xhsLogin.cancel(id) });
      }
      // 关注主页
      if (route === 'watches' && watches) {
        if (segments.length === 2 && method === 'POST') {
          const body = await readJson(request, 4096);
          try { await watches.add(body?.text); } catch (error) {
            if (error instanceof UserError) return json(response, 400, { error: error.message });
            throw error;
          }
          return json(response, 200, { watches: watches.view });
        }
        if (segments.length === 3 && method === 'DELETE') {
          return (await watches.remove(id)) ? json(response, 200, { watches: watches.view }) : json(response, 404, { error: '没有这个' });
        }
        if (segments.length === 4 && method === 'POST' && ['pause', 'resume'].includes(action)) {
          return (await watches.setPaused(id, action === 'pause')) ? json(response, 200, { watches: watches.view }) : json(response, 404, { error: '没有这个' });
        }
        if (segments.length === 4 && method === 'POST' && action === 'check') {
          const result = watches.requestCheck(id);
          if (result === 'missing') return json(response, 404, { error: '没有这个' });
          if (result === 'paused') return json(response, 409, { error: '已暂停，先点「继续」' });
          if (result === 'too-soon') return json(response, 429, { error: '刚查过，两分钟后再点' });
          return json(response, 200, { ok: true });
        }
      }
      if (route === 'cookies' && segments.length === 3 && platforms.includes(id)) {
        if (method === 'DELETE') { await cookies.clear(id); return json(response, 200, { cookies: cookies.view }); }
        if (method === 'PUT') {
          const body = await readJson(request, 20 * 1024);
          const pairs = parseCookie(body?.value);
          if (!pairs) return json(response, 400, { error: '没认出 Cookie，照下面「怎么复制 Cookie」再复制一次' });
          const version = await cookies.set(id, pairs);
          if (id === 'bilibili') await cookies.setCheck(id, version, await checkBilibili(cookies.forBrowser('bilibili')));
          return json(response, 200, { cookies: cookies.view });
        }
      }
      if (route === 'account' && segments.length === 2 && method === 'POST') {
        const body = await readJson(request, 4096);
        if (body?.key !== undefined && !auth.matches(body.key)) return json(response, 403, { error: '口令不对' });
        const result = await account.set({ username: body?.username, password: body?.password, currentPassword: body?.currentPassword, viaKey: body?.key !== undefined });
        if (result === 'ok') return json(response, 200, account.view);
        if (result === 'unavailable') return json(response, 503, { error: '账号暂时存不了' });
        if (result?.busy) return json(response, 429, { error: '试得太快了，等几秒再试' });
        if (result?.lockedSeconds) return json(response, 429, { error: `密码错太多次了，${Math.ceil(result.lockedSeconds / 60)} 分钟后再试（也可以改用口令验证）` });
        if (result === 'wrong') return json(response, 403, { error: '现在的密码不对' });
        return json(response, 400, { error: '用户名 1～32 个字，密码 8～128 位' });
      }
      return json(response, 404, { error: '没有这个接口' });
    } catch (error) {
      console.error('请求出错', request.method, (request.url ?? '').split('?')[0], error);
      if (!response.headersSent) json(response, 500, { error: '服务出错了' });
      else response.destroy();
    }
  };
}
