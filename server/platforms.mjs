// 认链接：从分享文字里找出链接，短链接跳到真正的地址，认出是哪个平台、哪条视频。
// 只去这三个平台自己的域名（跳转的每一步都查），下载视频文件也只从它们的视频服务器下。
export const desktopUA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
export const mobileUA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

const pageHosts = {
  xhs: ['xhslink.com', 'xhslink.cn', 'xiaohongshu.com', 'rednote.com'],
  douyin: ['douyin.com', 'iesdouyin.com'],
  bilibili: ['bilibili.com', 'b23.tv', 'bili2233.cn'],
  weibo: ['weibo.com', 'weibo.cn', 't.cn'],
  x: ['x.com', 'twitter.com', 'mobile.twitter.com'],
};
const mediaHosts = [
  'xhscdn.com', 'rednotecdn.com', 'xhscdn.net',
  'zjcdn.com', 'douyinvod.com', 'douyincdn.com', 'amemv.com', 'snssdk.com', 'douyinpic.com', 'byteimg.com', 'bytecdn.cn', '365yg.com', 'ixigua.com', 'douyinstatic.com',
  'bilivideo.com', 'bilivideo.cn', 'hdslb.com', 'akamaized.net', 'szbdyd.com', 'mcdn.bilivideo.cn',
  'sinaimg.cn', 'weibocdn.com',
  'video.twimg.com', 'pbs.twimg.com',
];

export const platformNames = { xhs: '小红书', douyin: '抖音', bilibili: 'B站', weibo: '微博', x: 'X' };

const under = (host, list) => list.some(d => host === d || host.endsWith('.' + d));

export function platformOf(url) {
  let host;
  try { host = new URL(url).hostname.toLowerCase(); } catch { return null; }
  for (const [name, list] of Object.entries(pageHosts)) if (under(host, list)) return name;
  return null;
}

export function mediaAllowed(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && (!u.port || u.port === '443') && !u.username && !u.password && under(u.hostname.toLowerCase(), mediaHosts);
  } catch { return false; }
}

// 分享文字里常是「复制打开抖音，看看【…】 https://v.douyin.com/xxx/ …」，取第一个认得的链接
export function findLink(text) {
  if (typeof text !== 'string' || text.length > 4000) return null;
  const candidates = text.match(/https?:\/\/[^\s<>"'，。！？、）】]+/gi) ?? [];
  // 没写 http 的，如 v.douyin.com/xxx、b23.tv/xxx、BV 号
  if (!candidates.length) {
    const bare = text.match(/(?:[a-z0-9-]+\.)*(?:douyin\.com|iesdouyin\.com|xhslink\.(?:com|cn)|xiaohongshu\.com|rednote\.com|bilibili\.com|b23\.tv|weibo\.com|weibo\.cn|x\.com|twitter\.com)\/[^\s<>"'，。！？、）】]*/i);
    if (bare) candidates.push('https://' + bare[0]);
  }
  for (const raw of candidates) {
    const url = raw.replace(/[.,;:!?)\]]+$/, '');
    if (platformOf(url)) return url;
  }
  const bv = text.match(/\bBV[0-9A-Za-z]{10}\b/);
  if (bv) return `https://www.bilibili.com/video/${bv[0]}/`;
  return null;
}

// 只把 Cookie 发给这些 https 主机（短链接域名不给，http 不给）
export function cookieHost(url, platform) {
  try {
    const u = new URL(url);
    const hosts = { xhs: ['xiaohongshu.com', 'rednote.com'], douyin: ['douyin.com'], bilibili: ['bilibili.com'], weibo: ['weibo.com', 'weibo.cn'], x: ['x.com', 'twitter.com'] }[platform] ?? [];
    return u.protocol === 'https:' && !u.port && under(u.hostname.toLowerCase(), hosts);
  } catch { return false; }
}

// 手动跟跳转，每一步都要还在这个平台的域名里；Cookie 每一步重新判断给不给，不许从 https 降到 http
export async function resolve(url, { ua = mobileUA, cookie = '', fetchImpl = fetch, hops = 6 } = {}) {
  const platform = platformOf(url);
  if (!platform) throw new UserError('不认得这个链接，只支持抖音、小红书、B站');
  let current = url;
  for (let i = 0; i < hops; i++) {
    const response = await fetchImpl(current, {
      redirect: 'manual', headers: { 'User-Agent': ua, 'Accept-Language': 'zh-CN,zh;q=0.9', ...(cookie && cookieHost(current, platform) ? { Cookie: cookie } : {}) },
      signal: AbortSignal.timeout(20_000),
    });
    const location = response.headers.get('location');
    if (response.status >= 300 && response.status < 400 && location) {
      response.body?.cancel().catch(() => {});
      const next = new URL(location, current).toString();
      if (platformOf(next) !== platform) throw new UserError('这个链接跳到了别的网站，没跟过去');
      if (new URL(current).protocol === 'https:' && new URL(next).protocol !== 'https:') throw new UserError('这个链接跳到了不加密的地址，没跟过去');
      current = next;
      continue;
    }
    return { platform, url: current, response };
  }
  throw new UserError('链接跳转次数太多');
}

// 认出是哪条（不发请求就能认的先认）
export function identify(url) {
  const u = new URL(url);
  const platform = platformOf(url);
  const path = u.pathname;
  if (platform === 'douyin') {
    const raw = u.searchParams.get('modal_id') ?? u.searchParams.get('vid') ?? path.match(/\/(?:video|note|share\/video|share\/note|share\/slides)\/(\d{8,})/)?.[1];
    const id = /^\d{8,25}$/.test(raw ?? '') ? raw : null;
    return { platform, id, short: !id };
  }
  if (platform === 'bilibili') {
    if (/\/bangumi\/|\/cheese\//.test(path)) throw new UserError('番剧和课程不支持，只支持普通投稿视频');
    const id = path.match(/\/video\/(BV[0-9A-Za-z]{10}|av\d+)/i)?.[1] ?? null;
    const p = Number(u.searchParams.get('p')) || 1;
    return { platform, id, p, short: !id };
  }
  if (platform === 'weibo') {
    // weibo.com/<用户>/<编号>、weibo.com/detail/<编号>、m.weibo.cn/status|detail/<编号>；编号是 9 位字母数字（bid）或 16 位数字（mid）
    if (/^\/tv\//.test(path)) throw new UserError('微博视频页的链接暂不支持：打开这条微博，点「分享 → 复制链接」');
    const id = path.match(/^\/(?:\d{5,12}|detail|status)\/([A-Za-z0-9]{9}|\d{16,17})(?:\/|$)/)?.[1] ?? null;
    return { platform, id, short: !id };
  }
  if (platform === 'x') {
    // x.com/<账号>/status/<编号>（也认 twitter.com、/i/status/<编号>，后面带 /photo/1、/video/1 的也行）
    const id = path.match(/^\/(?:[A-Za-z0-9_]{1,15}|i(?:\/web)?)\/status(?:es)?\/(\d{5,25})(?:\/|$)/)?.[1] ?? null;
    if (!id) throw new UserError('这不是 X 帖子的链接：打开帖子，点「分享 → 复制链接」');
    return { platform, id, short: false };
  }
  if (platform === 'xhs') {
    const id = path.match(/\/(?:explore|discovery\/item|item)\/([0-9a-f]{24})/)?.[1] ?? null;
    return { platform, id, short: !id };
  }
  return null;
}

// 给本人看的出错原因（其余的错只在日志里）
export class UserError extends Error {}

// 截字符串：按完整字符截，不把 emoji 切成半个（12-05：抖音标题被 .slice 切出半个 emoji，iPhone App 整份数据读不了）
export const cut = (text, n) => [...String(text ?? '')].slice(0, n).join('').toWellFormed();
