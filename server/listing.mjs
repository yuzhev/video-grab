// 读一个主页最新的视频列表（给「关注主页」用）。都只读第一页，够判断有没有新发的。
// 返回 { name, items: [{ id, url, title, time, pinned }] }，按平台给的顺序。
// - B 站：不登录就行。无头浏览器打开 UP 主空间的投稿页，读页面自己请求回来的 /x/space/wbi/arc/search。
// - 抖音：无头浏览器打开主页，读页面请求回来的 /aweme/v1/web/aweme/post/。不登录时抖音会拒（签名无效），要贴 Cookie（本人用小号）。
// - 小红书：电脑版主页不登录跳登录页，要贴 Cookie（本人用小号），带 Cookie 取主页网页里的 user.notes。
import { withPage } from './browser.mjs';
import { parseState, readCapped } from './extract.mjs';
import { UserError, cut, desktopUA, mobileUA, resolve } from './platforms.mjs';
import { xAll, xHandleOk, xLatest } from './x.mjs';

// 认主页：B 站 mid（纯数字）或空间链接；抖音、小红书主页链接或分享短链接
export async function identifyProfile(text) {
  const raw = typeof text === 'string' ? text.trim() : '';
  if (/^\d{1,16}$/.test(raw)) return { platform: 'bilibili', target: raw };
  const link = raw.match(/https?:\/\/[^\s<>"'，。！？、）】]+/i)?.[0] ?? (/^[\w.-]+\.(com|tv)\//i.test(raw) ? 'https://' + raw.split(/\s/)[0] : null);
  if (!link) throw new UserError('B 站填 UP 主的 mid（一串数字）；抖音、小红书、微博、X 贴主页链接');
  let url = link;
  let u = new URL(url);
  // 短链接先跳一下
  if (/(^|\.)(v\.douyin\.com|xhslink\.com|xhslink\.cn|b23\.tv|t\.cn)$/i.test(u.hostname)) {
    const got = await resolve(url, { ua: mobileUA });
    got.response.body?.cancel().catch(() => {});
    url = got.url;
    u = new URL(url);
  }
  const host = u.hostname.toLowerCase();
  if (/(^|\.)bilibili\.com$/.test(host)) {
    const mid = host === 'space.bilibili.com' ? u.pathname.match(/^\/(?:[a-zA-Z-]{2,10}\/)?(\d{1,16})(?:\/|$)/)?.[1] : null;
    if (mid) return { platform: 'bilibili', target: mid };
  }
  if (/(^|\.)(douyin|iesdouyin)\.com$/.test(host)) {
    const sec = u.pathname.match(/\/(?:user|share\/user)\/(MS4wLjABAAAA[\w-]{20,})/)?.[1] ?? u.searchParams.get('sec_uid');
    if (sec && /^MS4wLjABAAAA[\w-]{20,120}$/.test(sec)) return { platform: 'douyin', target: sec };
  }
  if (/(^|\.)(xiaohongshu|rednote)\.com$/.test(host)) {
    const id = u.pathname.match(/\/user\/profile\/([0-9a-f]{24})/)?.[1];
    if (id) return { platform: 'xhs', target: id };
  }
  // 微博（12-06 加）：weibo.com/u/<uid>、weibo.com/<uid>、m.weibo.cn/u|profile/<uid>；个性域名 weibo.com/<名字> 和 weibo.com/n/<昵称> 要查一下 uid
  // X（12-06 加）：x.com/<账号>、twitter.com/<账号>（后面带 /media 之类的也行）
  if (/(^|\.)(x|twitter)\.com$/.test(host)) {
    const handle = u.pathname.split('/')[1];
    if (xHandleOk(handle) && !/\/status\//.test(u.pathname)) return { platform: 'x', target: handle };
  }
  if (/(^|\.)weibo\.(com|cn)$/.test(host)) {
    const uid = u.pathname.match(/^\/(?:u\/|profile\/)?(\d{5,12})\/?$/)?.[1] ?? u.searchParams.get('uid');
    if (uid && /^\d{5,12}$/.test(uid)) return { platform: 'weibo', target: uid };
    const nick = u.pathname.match(/^\/n\/([^/]{1,40})\/?$/)?.[1];
    const custom = u.pathname.match(/^\/([A-Za-z][\w-]{2,30})\/?$/)?.[1];
    if ((nick || custom) && host === 'weibo.com' && !/^(u|n|p|tv|detail|status|ajax|hot|newlogin|login)$/i.test(custom ?? '')) {
      const found = await weiboUid(nick ? { screen_name: decodeURIComponent(nick) } : { custom });
      if (found) return { platform: 'weibo', target: found };
    }
  }
  throw new UserError('这不是主页链接。在 App 里打开作者主页，点右上角「分享 → 复制链接」');
}

export async function listProfile(platform, target, cookies, { signal } = {}) {
  if (platform === 'bilibili') return bilibili(target, cookies, signal);
  if (platform === 'douyin') return douyin(target, cookies, signal);
  if (platform === 'xhs') return xhs(target, cookies, signal);
  if (platform === 'weibo') return weiboLatest(target, cookies, signal);
  if (platform === 'x') return xLatest(target, cookies, signal);
  throw new UserError('不支持的平台');
}

// 等页面发出某个请求并读它的回复
function waitJson(page, test, ms = 45_000, valid = null) {
  return new Promise(done => {
    let last = null;
    const timer = setTimeout(() => done(last ?? { timeout: true }), ms);
    page.on('response', async r => {
      let u;
      try { u = new URL(r.url()); } catch { return; }
      if (!test(u)) return;
      const text = await r.text().catch(() => '');
      let json;
      try { json = JSON.parse(text); } catch { last = { status: r.status(), text: text.slice(0, 200) }; return; }   // 空的、被拦的：页面常会自己再请求一次，接着等
      if (valid && !valid(json)) { last = { status: r.status(), json, invalid: true }; return; }   // 带错误码的也接着等（审查第 4 轮第 6 条）
      clearTimeout(timer);
      done({ status: r.status(), json });
    });
  });
}

// 空间页自己的投稿列表请求时有时无（页面会跳语言版本、懒加载），改成在 B 站页面里请求公开的「按 UP 主列投稿」接口。
// 查得太勤 B 站会回网页而不是数据，当成「暂时被限制」，由上层拉长间隔。
async function bilibili(mid, cookies, signal) {
  const got = await withPage(cookies.forBrowser('bilibili'), async page => {
    await page.goto('https://www.bilibili.com/', { waitUntil: 'domcontentloaded', timeout: 30_000 });
    return page.evaluate(async mid => {
      const q = new URLSearchParams({ mid, keywords: '', ps: 20, pn: 1, orderby: 'pubdate' });
      const r = await fetch(`https://api.bilibili.com/x/series/recArchivesByKeywords?${q}`, { credentials: 'include' });
      const text = await r.text();
      let name = '';
      try { name = (await (await fetch(`https://api.bilibili.com/x/web-interface/card?mid=${mid}`, { credentials: 'include' })).json())?.data?.card?.name ?? ''; } catch {}
      try { return { status: r.status, json: JSON.parse(text), name }; } catch { return { status: r.status, blocked: true }; }
    }, mid);
  }, { signal });
  if (got.blocked) throw new UserError('B 站暂时限制了查询，过一阵会自动再试');
  const d = got.json;
  if (d?.code !== 0) throw new UserError(`B 站拒了这次查询（${d?.code ?? got.status} ${d?.message ?? ''}），稍后会再试`);
  if (!Array.isArray(d.data?.archives)) throw new UserError('B 站返回的数据不对，稍后会再试');
  const list = d.data.archives;
  if (!list.length && !got.name) throw new UserError('没找到这个 UP 主，mid 可能填错了');
  return {
    name: got.name || list[0]?.author?.name || '',
    items: list.map(v => ({ id: v.bvid, url: `https://www.bilibili.com/video/${v.bvid}/`, title: v.title, time: v.pubdate * 1000, pinned: false })),
  };
}

// 电脑版主页的作品列表接口在无头浏览器里会被抖音的校验拒掉（登录了也一样），
// 改用手机版分享主页：页面自己会请求 iesdouyin.com/web/api/v2/aweme/post/，不登录也给。
async function douyin(sec, cookies, signal) {
  const got = await withPage([], async page => {
    const list = waitJson(page, u => u.origin === 'https://www.iesdouyin.com' && u.pathname === '/web/api/v2/aweme/post/', 45_000,
      j => j?.status_code === 0 && Array.isArray(j.aweme_list));
    await page.goto(`https://www.iesdouyin.com/share/user/${sec}`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    const result = await list;
    return { ...result, title: await page.title().catch(() => '') };
  }, { mobile: true, signal });
  if (got.timeout) throw new UserError('抖音主页没给出作品列表，稍后再试');
  if (!got.json || got.invalid) throw new UserError('抖音拒了这次查询，过一阵会自动再试');
  const list = got.json.aweme_list;
  return {
    // 这份列表不带作者名和发布时间：名字从页面标题「XX的主页 - …」取；新不新只看以前见没见过
    name: got.title.replace(/的主页.*$/, '').replace(/ - 抖音$/, '').trim(),
    items: list
      .filter(a => !(a.images?.length) && a.aweme_type !== 68)   // 图文不算
      .map(a => ({ id: String(a.aweme_id), url: `https://www.douyin.com/video/${a.aweme_id}`, title: cut(a.desc, 80), time: a.create_time ? a.create_time * 1000 : null, pinned: !!(a.is_top || a.label_top_text?.length) })),
  };
}

async function xhs(userId, cookies, signal) {
  const cookie = cookies.header('xhs');
  if (!cookie) throw new UserError('小红书要先在设置里贴 Cookie（用小号）才能监控');
  const response = await fetch(`https://www.rednote.com/user/profile/${userId}`, {
    headers: { 'User-Agent': desktopUA, Cookie: cookie, 'Accept-Language': 'zh-CN,zh;q=0.9' }, redirect: 'manual', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000),
  });
  if (response.status >= 300 && response.status < 400) {
    response.body?.cancel().catch(() => {});
    throw new UserError('小红书要求重新登录（小号的 Cookie 可能失效了，去设置里重贴）');
  }
  if (!response.ok) { response.body?.cancel().catch(() => {}); throw new UserError(`小红书主页打不开（${response.status}）`); }
  const html = await readCapped(response, 8 * 1024 * 1024);
  const state = parseState(html, 'window.__INITIAL_STATE__');
  const user = state?.user;
  const pages = user?.notes?._value ?? user?.notes?.value ?? user?.notes ?? [];
  const notes = (Array.isArray(pages[0]) ? pages[0] : pages).filter(Boolean);
  if (!notes.length && !user?.userPageData) throw new UserError('没读到小红书主页的笔记（小号的 Cookie 可能失效了）');
  const info = user?.userPageData?._value ?? user?.userPageData?.value ?? user?.userPageData ?? {};
  return {
    name: info?.basicInfo?.nickname ?? notes[0]?.noteCard?.user?.nickname ?? notes[0]?.noteCard?.user?.nickName ?? '',
    items: notes
      .map(n => ({ card: n.noteCard ?? n, id: n.id ?? n.noteCard?.noteId, token: n.xsecToken ?? n.noteCard?.xsecToken }))
      .filter(n => n.id && /^[0-9a-f]{24}$/.test(n.id) && n.card?.type === 'video')
      .map(n => ({
        id: n.id,
        url: `https://www.xiaohongshu.com/explore/${n.id}${n.token ? `?xsec_token=${encodeURIComponent(n.token)}&xsec_source=pc_user` : ''}`,
        title: n.card.displayTitle ?? n.card.title ?? '', time: null, pinned: !!n.card.interactInfo?.sticky,
      })),
  };
}

// ---------- 整个主页（本人 12-06：「批量下 B 站/小红书/抖音作者主页所有视频」） ----------
// 一页页读到底，每读一页调 onPage(items, { name, total })。抖音不在这里（要靠本人 Chrome 里的插件读）。
export async function listAll(platform, target, cookies, { signal, onPage }) {
  if (platform === 'bilibili') return bilibiliAll(target, cookies, signal, onPage);
  if (platform === 'xhs') return xhsAll(target, cookies, signal, onPage);
  if (platform === 'weibo') return weiboAll(target, cookies, signal, onPage);
  if (platform === 'x') return xAll(target, cookies, signal, onPage);
  throw new UserError('这个平台不在网站这边读');
}

const pause = (ms, signal) => new Promise((done, fail) => {
  const t = setTimeout(done, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); fail(signal.reason); }, { once: true });
});

// B 站：在 B 站页面里一页页请求公开的「按 UP 主列投稿」，每页 50 条，页与页之间隔 2～4 秒
async function bilibiliAll(mid, cookies, signal, onPage) {
  return withPage(cookies.forBrowser('bilibili'), async page => {
    await page.goto('https://www.bilibili.com/', { waitUntil: 'domcontentloaded', timeout: 30_000 });
    const name = await page.evaluate(async mid => {
      try { return (await (await fetch(`https://api.bilibili.com/x/web-interface/card?mid=${mid}`, { credentials: 'include' })).json())?.data?.card?.name ?? ''; } catch { return ''; }
    }, mid);
    let count = 0;
    for (let pn = 1; pn <= 400; pn++) {
      if (signal?.aborted) throw signal.reason;
      const got = await page.evaluate(async ({ mid, pn }) => {
        const q = new URLSearchParams({ mid, keywords: '', ps: 50, pn, orderby: 'pubdate' });
        const r = await fetch(`https://api.bilibili.com/x/series/recArchivesByKeywords?${q}`, { credentials: 'include' });
        try { return JSON.parse(await r.text()); } catch { return { blocked: r.status }; }
      }, { mid, pn });
      if (got.blocked) throw new UserError('B 站暂时限制了查询，过一阵再点「重试读取」');
      if (got.code !== 0) throw new UserError(`B 站拒了这次查询（${got.code} ${got.message ?? ''}），过一阵再点「重试读取」`);
      const list = got.data?.archives ?? [];
      const total = got.data?.page?.total ?? null;
      count += list.length;
      await onPage(list.map(v => ({ id: v.bvid, url: `https://www.bilibili.com/video/${v.bvid}/`, title: cut(v.title, 80), seconds: v.duration ?? null })), { name: name || list[0]?.author?.name || '', total });
      if (!list.length || (total && count >= total)) break;
      await pause(2000 + Math.random() * 2000, signal);
    }
    return { count };
  }, { signal, timeoutMs: 60 * 60_000 });
}

// 小红书：带 Cookie 打开作者主页，一直往下滚，读页面自己请求回来的 user_posted（第一页在网页数据里）
async function xhsAll(userId, cookies, signal, onPage) {
  if (!cookies.pairs('xhs').length) throw new UserError('小红书要先在设置里贴 Cookie（用小号）');
  return withPage(cookies.forBrowser('xhs', '.rednote.com'), async page => {
    const pages = [];
    page.on('response', async r => {
      let u;
      try { u = new URL(r.url()); } catch { return; }
      if (u.pathname !== '/api/sns/web/v1/user_posted') return;
      try { pages.push(await r.json()); } catch { pages.push({ bad: r.status() }); }
    });
    await page.goto(`https://www.rednote.com/user/profile/${userId}`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    if (/captcha|website-login|\/login/.test(page.url())) throw new UserError('小红书要求登录或做安全验证（小号 Cookie 可能失效了）');
    await page.waitForTimeout(3000);
    const first = await page.evaluate(() => {
      const u = window.__INITIAL_STATE__?.user;
      const raw = u?.notes?._value ?? u?.notes?.value ?? u?.notes ?? [];
      const list = (Array.isArray(raw[0]) ? raw[0] : raw).filter(Boolean);
      const info = u?.userPageData?._value ?? u?.userPageData?.value ?? u?.userPageData ?? {};
      return { name: info?.basicInfo?.nickname ?? '', notes: list.map(n => ({ id: n.id ?? n.noteCard?.noteId, token: n.xsecToken ?? n.noteCard?.xsecToken, type: n.noteCard?.type, title: n.noteCard?.displayTitle ?? '' })) };
    }).catch(() => ({ name: '', notes: [] }));
    const map = n => ({ id: n.id, url: `https://www.xiaohongshu.com/explore/${n.id}${n.token ? `?xsec_token=${encodeURIComponent(n.token)}&xsec_source=pc_user` : ''}`, title: cut(n.title, 80), type: n.type === 'video' ? 'video' : 'images' });
    const ok = n => /^[0-9a-f]{24}$/.test(n.id ?? '');
    await onPage(first.notes.filter(ok).map(map), { name: first.name, total: null });
    let used = 0, quiet = 0;
    for (let i = 0; i < 1500; i++) {
      if (signal?.aborted) throw signal.reason;
      await page.mouse.wheel(0, 4000);
      await pause(2000 + Math.random() * 1500, signal);
      if (/captcha/.test(page.url())) throw new UserError('小红书要求做安全验证（滑块），先停下了');
      const fresh = pages.slice(used);
      used = pages.length;
      for (const p of fresh) {
        if (p.bad || (p.code !== 0 && p.success !== true)) throw new UserError(`小红书拒了读取主页（${p.code ?? p.bad} ${p.msg ?? ''}），过一阵再点「重试读取」`);
        await onPage((p.data?.notes ?? []).map(n => ({ id: n.note_id, token: n.xsec_token, type: n.type, title: n.display_title })).filter(ok).map(map), { name: first.name, total: null });
        if (p.data?.has_more === false) return { done: true };
      }
      quiet = fresh.length ? 0 : quiet + 1;
      // 第一页就是全部（笔记少）时小红书不会再请求；滚了一阵没新请求就当读完
      if (quiet >= 6) return { done: true };
    }
    return { done: false };
  }, { signal, timeoutMs: 90 * 60_000 });
}

// ---------- 微博（12-06 加） ----------
// 不登录：只能用手机版 m.weibo.cn 读最新 10 条（第 2 页起要登录，回 ok:-100）——够「关注的主页」看新发的。
// 登录了（设置里「微博」一栏扫码登录）：电脑版 weibo.com 的 /ajax/statuses/mymblog 能一页页翻到底。
// 只要本人自己发的、带视频或图片的；转发的、纯文字的不要。

// 一条微博 → 列表里的一项（没有视频、图片的返回 null）
function weiboItem(m, uid) {
  if (!m || m.retweeted_status) return null;
  const bid = m.mblogid ?? m.bid;
  if (!/^[0-9A-Za-z]{9}$/.test(bid ?? '')) return null;
  const video = m.page_info?.object_type === 'video' || m.page_info?.type === 'video';
  const pics = (m.pic_num ?? 0) > 0 || (m.pic_ids?.length ?? 0) > 0 || (m.mix_media_info?.items?.length ?? 0) > 0;
  if (!video && !pics) return null;
  const text = String(m.text_raw ?? m.text ?? '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
  return { id: bid, url: `https://weibo.com/${uid}/${bid}`, title: cut(text, 80), type: video ? 'video' : 'images', time: m.created_at ? Date.parse(m.created_at) || null : null, pinned: !!(m.isTop || m.mblogtype === 2) };
}

async function weiboUid(query) {
  return withPage([], async page => {
    await page.goto('https://weibo.com/', { waitUntil: 'domcontentloaded', timeout: 30_000 });
    for (let i = 0; i < 6; i++) {
      const uid = await page.evaluate(async q => {
        try { const j = JSON.parse(await (await fetch('/ajax/profile/info?' + new URLSearchParams(q), { credentials: 'include' })).text()); return j?.data?.user?.idstr ?? null; } catch { return undefined; }
      }, query).catch(() => undefined);
      if (uid !== undefined) return uid && /^\d{5,12}$/.test(uid) ? uid : null;
      await page.waitForTimeout(2500);   // 访客身份还没办好
    }
    return null;
  }, {});
}

async function weiboLatest(uid, cookies, signal) {
  const got = await withPage([], async page => {
    await page.goto(`https://m.weibo.cn/u/${uid}`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await page.waitForTimeout(3000);
    return page.evaluate(async uid => {
      const r = await fetch(`/api/container/getIndex?type=uid&value=${uid}&containerid=107603${uid}`, { credentials: 'include', headers: { 'X-Requested-With': 'XMLHttpRequest', 'MWeibo-Pwa': '1' } });
      try { return JSON.parse(await r.text()); } catch { return { blocked: r.status }; }
    }, uid);
  }, { mobile: true, signal });
  if (got.blocked) throw new UserError('微博暂时限制了查询，过一阵会自动再试');
  if (got.ok !== 1) throw new UserError('微博没给出这个主页的内容，稍后会再试');
  const blogs = (got.data?.cards ?? []).map(c => c.mblog).filter(Boolean);
  if (!blogs.length) throw new UserError('这个微博主页没读到内容（可能没发过或设了可见范围）');
  return { name: blogs[0]?.user?.screen_name ?? '', items: blogs.map(m => weiboItem(m, uid)).filter(Boolean) };
}

async function weiboAll(uid, cookies, signal, onPage) {
  if (!cookies.pairs('weibo').length) throw new UserError('微博要先登录才能翻到底：去设置的「微博」一栏点「扫码登录」，再点「重试读取」');
  return withPage(cookies.forBrowser('weibo'), async page => {
    await page.goto('https://weibo.com/', { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await page.waitForTimeout(3000);
    const get = url => page.evaluate(async url => {
      const r = await fetch(url, { credentials: 'include' });
      try { return JSON.parse(await r.text()); } catch { return { blocked: r.status }; }
    }, url);
    const info = await get(`/ajax/profile/info?uid=${uid}`);
    const name = info?.data?.user?.screen_name ?? '';
    let since = '', count = 0;
    for (let p = 1; p <= 3000; p++) {
      if (signal?.aborted) throw signal.reason;
      const d = await get(`/ajax/statuses/mymblog?uid=${uid}&page=${p}&feature=0${since ? '&since_id=' + encodeURIComponent(since) : ''}`);
      if (d.blocked === 403 || d.blocked === 401) throw new UserError('微博的登录过期了：去设置的「微博」一栏重新扫码登录，再点「重试读取」');
      if (d.blocked) throw new UserError('微博暂时限制了查询，过一阵再点「重试读取」');
      if (d.ok !== 1) throw new UserError(`微博拒了这次查询（${d.ok ?? ''} ${d.msg ?? ''}），过一阵再点「重试读取」`);
      const list = d.data?.list ?? [];
      count += list.length;
      await onPage(list.map(m => weiboItem(m, uid)).filter(Boolean), { name, total: null });
      since = d.data?.since_id ?? '';
      if (!list.length || !since) break;
      await pause(2500 + Math.random() * 2500, signal);
    }
    return { count };
  }, { signal, timeoutMs: 6 * 3600_000 });
}
