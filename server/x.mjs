// X（推特）（本人 12-06：「从 X 上下作者主页全部视频」+ 关注的主页）。
// - X 不登录什么都不给（无头浏览器打开直接 403）；本人在设置里贴了小号的 auth_token、ct0，带上就能正常打开。
// - 都是打开 X 的页面，读页面自己请求回来的数据（TweetDetail、UserTweets 等），不自己拼 X 的接口、不碰它的防机器人校验。
// - 视频挑码率最高的 mp4（video.twimg.com），图片取原图（pbs.twimg.com …?name=orig）。
import { withPage } from './browser.mjs';
import { UserError, cut, mediaAllowed } from './platforms.mjs';

const site = 'https://x.com';
const reserved = /^(home|explore|i|search|settings|messages|notifications|compose|login|logout|signup|tos|privacy|hashtag|intent|share|status|jobs|premium|lists|communities|bookmarks)$/i;

export const xHandleOk = h => /^[A-Za-z0-9_]{1,15}$/.test(h ?? '') && !reserved.test(h);

function needCookie(cookies) {
  if (!cookies.pairs('x').some(p => p.name === 'auth_token')) throw new UserError('X 要先在设置里贴小号的 Cookie（auth_token 和 ct0）');
}

// 把 X 回来的数据里所有带媒体的帖子挑出来：{ id, handle, name, text, media, retweet }
export function tweetsIn(json, out = new Map()) {
  const walk = (o, depth) => {
    if (!o || typeof o !== 'object' || depth > 60) return;
    const t = o.__typename === 'TweetWithVisibilityResults' ? o.tweet : o;
    if (t?.rest_id && t.legacy && (t.__typename === 'Tweet' || t.legacy.full_text !== undefined)) {
      const user = t.core?.user_results?.result;
      const handle = user?.core?.screen_name ?? user?.legacy?.screen_name ?? '';
      const media = t.legacy.extended_entities?.media ?? [];
      if (!out.has(t.rest_id)) {
        out.set(t.rest_id, {
          id: t.rest_id, handle, name: user?.core?.name ?? user?.legacy?.name ?? handle,
          text: String(t.note_tweet?.note_tweet_results?.result?.text ?? t.legacy.full_text ?? '').replace(/https:\/\/t\.co\/\w+/g, '').replace(/\s+/g, ' ').trim(),
          media, retweet: !!t.legacy.retweeted_status_result,
        });
      }
    }
    for (const v of Array.isArray(o) ? o : Object.values(o)) walk(v, depth + 1);
  };
  walk(json, 0);
  return out;
}

const bestMp4 = m => (m.video_info?.variants ?? []).filter(v => v.content_type === 'video/mp4' && mediaAllowed(v.url))
  .sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0));
const origPhoto = url => {
  const u = new URL(url);
  const ext = u.pathname.match(/\.(\w+)$/)?.[1] ?? 'jpg';
  return `https://${u.hostname}${u.pathname.replace(/\.\w+$/, '')}?format=${ext}&name=orig`;
};

// 一条帖子 → 下载计划（和别的平台一样的格式）
export function xPlan(t) {
  const media = t.media.filter(m => ['photo', 'video', 'animated_gif'].includes(m.type));
  if (!media.length) throw new UserError('这条帖子里没有视频或图片');
  const title = cut(t.text, 60) || 'X 帖子';
  const author = t.name || t.handle;
  const base = { platform: 'x', id: t.id, title, author, referer: 'https://x.com/', notes: [] };
  // 只有一个视频：当视频下
  if (media.length === 1 && media[0].type !== 'photo') {
    const list = bestMp4(media[0]);
    if (!list.length) throw new UserError('这条帖子的视频地址用不了');
    const h = media[0].original_info?.height, w = media[0].original_info?.width;
    return { ...base, kind: 'video', cover: media[0].media_url_https ?? null, duration: Math.round((media[0].video_info?.duration_millis ?? 0) / 1000) || null,
      parts: [{ kind: 'video+audio', sources: list.map(v => ({ url: v.url, label: w && h ? `${Math.min(w, h)}P` : '' })) }] };
  }
  // 几张图（视频夹在里面的话：封面当图，视频当「实况」一起存）
  const images = media.map(m => ({
    sources: [{ url: origPhoto(m.media_url_https), label: '原图' }].filter(x => mediaAllowed(x.url)),
    live: m.type === 'photo' ? [] : bestMp4(m).slice(0, 1).map(v => ({ url: v.url, label: '视频' })),
  })).filter(x => x.sources.length);
  if (!images.length) throw new UserError('这条帖子的图片地址用不了');
  return { ...base, kind: 'images', cover: images[0].sources[0].url, images };
}

// 单条：打开帖子页，等页面自己取回这条帖子的数据
export async function xTweet(id, cookies, { log = () => {}, signal } = {}) {
  needCookie(cookies);
  const found = await withPage(cookies.forBrowser('x'), async page => {
    const all = new Map();
    let hit = null;
    const got = new Promise(done => {
      page.on('response', async r => {
        if (!/\/i\/api\/graphql\/[^/]+\/(TweetDetail|TweetResultByRestId)/.test(r.url())) return;
        try { tweetsIn(await r.json(), all); } catch { return; }
        if (all.has(id)) { hit = all.get(id); done(); }
      });
    });
    await page.goto(`${site}/i/status/${id}`, { waitUntil: 'domcontentloaded', timeout: 40_000 });
    await Promise.race([got, new Promise(done => setTimeout(done, 25_000))]);
    return hit;
  }, { signal });
  if (!found) throw new UserError('X 没给出这条帖子（可能被删了、设了保护，或者小号的 Cookie 失效了）');
  log(`X ${id}：${found.media.map(m => m.type).join('+') || '没有媒体'}`);
  return xPlan(found);
}

// 作者主页的帖子：带媒体的、作者自己发的（转发的不要）
const listItem = (t, handle) => {
  if (t.retweet || !t.media.length || (handle && t.handle && t.handle.toLowerCase() !== handle.toLowerCase())) return null;
  const video = t.media.some(m => m.type !== 'photo');
  return { id: t.id, url: `${site}/${t.handle || handle}/status/${t.id}`, title: cut(t.text, 80), type: video && t.media.length === 1 ? 'video' : 'images', time: null, pinned: false };
};

// 打开「帖子」页，一边滚一边读页面取回来的帖子列表；onBatch(新的帖子们) 每读到一批调一次
async function scrollPosts(handle, cookies, { signal, maxScrolls, onBatch }) {
  needCookie(cookies);
  return withPage(cookies.forBrowser('x'), async page => {
    const all = new Map();
    let bad = null, name = '';
    page.on('response', async r => {
      const op = r.url().match(/\/i\/api\/graphql\/[^/]+\/(\w+)/)?.[1];
      if (!op) return;
      if (op === 'UserByScreenName') { try { const j = await r.json(); name = j?.data?.user?.result?.core?.name ?? j?.data?.user?.result?.legacy?.name ?? ''; } catch {} return; }
      // 帖子列表的名字 X 会改（12-06 是 UserOriginalsTimeline，以前叫 UserTweets）：作者主页时间线这一类都认
      if (!/^User\w*(Tweets|Timeline)$/.test(op)) return;
      if (r.status() !== 200) { bad = r.status(); return; }
      try { tweetsIn(await r.json(), all); } catch {}
    });
    const resp = await page.goto(`${site}/${handle}`, { waitUntil: 'domcontentloaded', timeout: 40_000 });
    if (resp && resp.status() === 403) throw new UserError('X 拒绝打开（小号的 Cookie 可能失效了，去设置里重贴）');
    if (/\/login|\/i\/flow/.test(page.url())) throw new UserError('X 要求重新登录：去设置里重贴小号的 Cookie');
    await page.waitForTimeout(6000);
    let handed = 0, quiet = 0;
    const flush = async () => {
      const list = [...all.values()];
      if (list.length > handed) { const fresh = list.slice(handed); handed = list.length; await onBatch(fresh, name); return true; }
      return false;
    };
    for (let i = 0; i < maxScrolls; i++) {
      if (signal?.aborted) throw signal.reason;
      if (bad === 429) throw new UserError('X 说查得太勤了（429），过一阵再点「重试读取」');
      quiet = (await flush()) ? 0 : quiet + 1;
      if (quiet >= 6) break;   // 滚了好几下都没有新的：到底了
      await page.mouse.wheel(0, 5000);
      await page.waitForTimeout(3000 + Math.random() * 2000);
    }
    await flush();
    if (!all.size) throw new UserError('没读到这个 X 主页的帖子（账号不存在、设了保护，或者小号的 Cookie 失效了）');
  }, { signal, timeoutMs: 6 * 3600_000 });
}

export async function xLatest(handle, cookies, signal) {
  let items = [], name = '';
  await scrollPosts(handle, cookies, { signal, maxScrolls: 1, onBatch: (list, n) => { name = n; items.push(...list.map(t => listItem(t, handle)).filter(Boolean)); } });
  return { name: name || handle, items };
}

export async function xAll(handle, cookies, signal, onPage) {
  await scrollPosts(handle, cookies, { signal, maxScrolls: 5000, onBatch: (list, n) => onPage(list.map(t => listItem(t, handle)).filter(Boolean), { name: n || handle, total: null }) });
}
