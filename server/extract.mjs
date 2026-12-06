// 三个平台各自怎么拿到「最清楚的那一份」：
// - 小红书：手机版网页里就有笔记数据，里面的 originVideoKey 是作者上传的原文件（4K 原片就是它），拿不到再退到压缩过的最高一档。
// - 抖音：服务器上开无头浏览器打开视频页，读页面自己取回来的视频信息，从各档里挑分辨率最高、码率最高的。
//   抖音不保留作者上传的原文件，这一档就是能拿到的最清楚的。
// - B 站：同样开无头浏览器，在页面里按最高画质要一次播放地址（画面和声音分开），下完用 ffmpeg 合成一个文件。
//   不贴 Cookie 只给 480P，1080P+、4K 要大会员账号的 Cookie。
import { withPage } from './browser.mjs';
import { UserError, cut, desktopUA, identify, mediaAllowed, mobileUA, resolve } from './platforms.mjs';
import { xTweet } from './x.mjs';

const maxImages = 99;
// 解析时就用不了、或者超过 99 张的，完成时说一句（审查第 4 轮第 9 条）
function skippedNote(all, images) {
  const bad = all.filter(x => !x.sources.length).length;
  const over = Math.max(0, all.length - bad - images.length);
  return [bad ? `${bad} 张图拿不到地址，没下` : '', over ? `超过 ${maxImages} 张，后面 ${over} 张没下` : ''].filter(Boolean);
}   // 一条图文最多下 99 张（文件编号、下载地址都是两三位数）

export async function extract(url, cookies, { log = () => {}, signal } = {}) {
  if (signal?.aborted) throw signal.reason;
  let info = identify(url);
  if (info.platform === 'xhs') return xhs(url, cookies, log);
  if (info.platform === 'x') return xTweet(info.id, cookies, { log, signal });
  if (info.short) {
    const { url: real, response } = await resolve(url, { ua: mobileUA });
    if (signal?.aborted) { response.body?.cancel().catch(() => {}); throw signal.reason; }
    info = identify(real);
    // 微博 App 的分享页（mapp.api.weibo.cn/fx/…）地址里没有编号，从网页里找
    if (!info.id && info.platform === 'weibo' && response.ok) {
      const html = await readCapped(response, 4 * 1024 * 1024).catch(() => '');
      info.id = html.match(/weibo\.com\/\d{5,12}\/([A-Za-z0-9]{9})\b/)?.[1] ?? html.match(/["'](?:mid|id)["']\s*:\s*["']?(\d{16,17})\b/)?.[1] ?? null;
    } else {
      response.body?.cancel().catch(() => {});
    }
    if (!info.id) throw new UserError('这个链接里没找到视频');
  }
  if (info.platform === 'weibo') return weibo(info.id, cookies, log, signal);
  return info.platform === 'douyin' ? douyin(info.id, cookies, log, signal) : bilibili(info.id, info.p, cookies, log, signal);
}

// ---------- 小红书 ----------
// 先不带 Cookie：小红书笔记不登录就能看；带上本人贴的小号 Cookie 反而容易被要求「安全验证」
// （12-05 点赞清理时 33 条都撞上了验证）。不带看不了（要登录的笔记）才带 Cookie 再试。
async function xhs(url, cookies, log) {
  let page = await xhsPage(url, '');
  if (!page.note && cookies.pairs('xhs').length) {
    log('小红书：不登录看不了，带 Cookie 再试');
    page = await xhsPage(url, cookies.header('xhs'));
  }
  if (page.captcha) throw new UserError('小红书要求做安全验证（小号的网页登录被盯上了），先停一阵再试');
  if (page.login) throw new UserError('小红书要求登录才能看这条，去设置里贴小红书的 Cookie 再试');
  return xhsFromNote(page.note, page.id, log);
}

async function xhsPage(url, cookie) {
  const { url: real, response } = await resolve(url, { ua: mobileUA, cookie });
  const path = new URL(real).pathname;
  if (/captcha/.test(path)) { response.body?.cancel().catch(() => {}); return { captcha: true }; }
  if (/\/login\b/.test(path)) { response.body?.cancel().catch(() => {}); return { login: true }; }
  if (!response.ok) { response.body?.cancel().catch(() => {}); throw new UserError(`小红书打不开这条笔记（${response.status}）`); }
  const html = await readCapped(response, 8 * 1024 * 1024);
  const id = identify(real)?.id;
  const state = parseState(html, 'window.__INITIAL_STATE__');
  // 电脑版放在 note.noteDetailMap[id].note，手机版放在 noteData.data.noteData
  const map = state?.note?.noteDetailMap ?? {};
  const note = (id && map[id]?.note) || Object.values(map).map(x => x?.note).find(n => n?.noteId || n?.type)
    || state?.noteData?.data?.noteData;
  return { note: note ?? null, id };
}

function xhsFromNote(note, id, log) {
  if (!note) throw new UserError('没读到这条笔记，可能被删了或者只有作者能看');
  if (note.type !== 'video' || !note.video) return xhsImages(note, id);
  const streams = Object.values(note.video.media?.stream ?? {}).flat().filter(Boolean)
    .sort((a, b) => (b.width * b.height - a.width * a.height) || (b.avgBitrate ?? b.videoBitrate ?? 0) - (a.avgBitrate ?? a.videoBitrate ?? 0));
  const sources = [];
  const key = note.video.consumer?.originVideoKey;
  if (key && /^[\w\/.-]+$/.test(key)) {
    for (const host of ['sns-video-bd.xhscdn.com', 'sns-video-hw.xhscdn.com', 'sns-video-al.xhscdn.com', 'sns-video-qc.xhscdn.com']) {
      sources.push({ url: `https://${host}/${key}`, label: '原片' });
    }
  }
  for (const s of streams) {
    for (const u of [s.masterUrl, ...(s.backupUrls ?? [])].filter(Boolean)) {
      sources.push({ url: u.replace(/^http:/, 'https:'), label: `${Math.min(s.width, s.height)}P 压缩版` });
    }
  }
  const media = sources.filter(s => mediaAllowed(s.url));
  if (!media.length) throw new UserError('这条笔记里没找到视频地址');
  log(`小红书 ${id}：原片 ${key ? '有' : '没有'}，压缩档 ${streams.length} 个`);
  return {
    platform: 'xhs', id: id ?? note.noteId,
    title: clean(note.title) || cut(clean(note.desc), 60) || '小红书视频',
    author: note.user?.nickname ?? note.user?.nickName ?? '',
    cover: (note.imageList?.[0]?.urlDefault ?? note.imageList?.[0]?.url ?? note.imageList?.[0]?.urlPre ?? '').replace(/^http:/, 'https:') || null,
    referer: 'https://www.xiaohongshu.com/',
    kind: 'video',
    parts: [{ kind: 'video+audio', sources: media }],
    notes: key ? [] : ['拿不到原文件，已下小红书最高画质'],
  };
}

// 小红书图文：每张图的 fileId 拼到 sns-img-*.xhscdn.com 上是作者上传的原图（实测 PNG 2.3 MB，网页给的只是 230 KB 的压缩 JPG）。
// 拿不到 fileId 就从网页图片地址里截出来；都不行退到网页那张。实况照片（livePhoto）另外带上它的视频。
function xhsImages(note, id) {
  const list = note.imageList ?? [];
  if (!list.length) throw new UserError('这条笔记里没有图片也没有视频');
  const https = u => String(u ?? '').replace(/^\/\//, 'https://').replace(/^http:/, 'https:');
  const all = list.map((im, i) => {
    const page = https(im.urlDefault ?? im.url ?? im.infoList?.find(x => x.imageScene === 'H5_DTL')?.url ?? im.urlPre);
    const fileId = im.fileId ?? page.match(/^https:\/\/[^/]+\/\d{12}\/[0-9a-f]{32}\/(.+?)(?:!|\?|$)/)?.[1] ?? null;
    const sources = [];
    if (fileId && /^[\w\/.-]+$/.test(fileId)) {
      for (const host of ['sns-img-bd.xhscdn.com', 'sns-img-qc.xhscdn.com', 'sns-img-hw.xhscdn.com']) sources.push({ url: `https://${host}/${fileId}`, label: '原图' });
    }
    if (page) sources.push({ url: page, label: '网页图' });
    const liveUrls = im.livePhoto ? Object.values(im.stream ?? {}).flat().filter(Boolean).flatMap(x => [x.masterUrl, ...(x.backupUrls ?? [])]).filter(Boolean).map(https) : [];
    return {
      sources: sources.filter(x => mediaAllowed(x.url)),
      live: liveUrls.map(url => ({ url, label: '实况' })).filter(x => mediaAllowed(x.url)),
    };
  });
  const images = all.filter(x => x.sources.length).slice(0, maxImages);
  if (!images.length) throw new UserError('这条笔记的图片地址用不了');
  return {
    platform: 'xhs', id: id ?? note.noteId,
    title: clean(note.title) || cut(clean(note.desc), 60) || '小红书图文',
    author: note.user?.nickname ?? note.user?.nickName ?? '',
    cover: images[0].sources.at(-1).url,
    referer: 'https://www.xiaohongshu.com/',
    kind: 'images', images, notes: skippedNote(all, images),
  };
}

// ---------- 抖音 ----------
// 先不带 Cookie：带上本人贴的抖音小号 Cookie 时，抖音的校验会直接拒绝（12-05 实测：Sign Invalid、页面跳到精选）。
// 不带拿不到（要登录才能看的视频）再带 Cookie 试一次。
async function douyin(id, cookies, log, signal) {
  // 抖音偶尔不给（实测三次里会有一次拿不到）：不带 Cookie 换个新页面再试一次
  let detail = await douyinDetail(id, [], signal);
  if (detail === 'timeout' || !detail?.aweme_detail) {
    log(`抖音 ${id}：第一次没拿到，再试一次`);
    detail = await douyinDetail(id, [], signal);
  }
  if ((detail === 'timeout' || !detail?.aweme_detail) && cookies.pairs('douyin').length) {
    log(`抖音 ${id}：不带 Cookie 没拿到，带 Cookie 再试`);
    detail = await douyinDetail(id, cookies.forBrowser('douyin'), signal);
  }
  return douyinPlan(id, detail, log);
}

async function douyinDetail(id, browserCookies, signal) {
  return withPage(browserCookies, async page => {
    const got = new Promise(done => {
      page.on('response', async r => {
        let u;
        try { u = new URL(r.url()); } catch { return; }
        if (u.origin !== 'https://www.douyin.com' || u.pathname !== '/aweme/v1/web/aweme/detail/' || u.searchParams.get('aweme_id') !== id) return;
        // 被拦的、空的回复不算：页面常会自己再请求一次，接着等
        try { const j = await r.json(); if (j?.aweme_detail || j?.status_code === 0) done(j); } catch {}
      });
    });
    await page.goto(`https://www.douyin.com/video/${id}`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    return Promise.race([got, new Promise(done => setTimeout(() => done('timeout'), 25_000))]);
  }, { signal });
}

// 抖音视频时长（接口里是毫秒）；读不到给 null
export function douyinSeconds(item) {
  const ms = Number(item?.video?.duration || item?.duration || 0);
  return ms > 0 ? Math.round(ms / 1000) : null;
}

// Chrome 插件在抖音页面里读到的一条（和详情接口的 aweme_detail 一个样子）：直接算出下载计划
export function douyinPlanFromItem(item) {
  const id = String(item?.aweme_id ?? '');
  if (!/^\d{8,25}$/.test(id)) throw new UserError('视频编号不对');
  return douyinPlan(id, { aweme_detail: item }, () => {});
}

function douyinPlan(id, detail, log) {
  if (detail === 'timeout' || !detail) throw new UserError('没拿到抖音视频，稍后再试；总这样就去设置贴抖音 Cookie');
  const item = detail.aweme_detail;
  if (!item) throw new UserError('这条视频不存在、被删了，或者只有登录才能看');
  // 图文：抖音会给图文配一段「轮播视频」，那不是作者的原图，要下 images 里的每一张
  if (item.images?.length) return douyinImages(item, id);
  const v = item.video ?? {};
  const rates = (v.bit_rate ?? []).filter(r => r.play_addr?.url_list?.length)
    .sort((a, b) => (b.play_addr.width * b.play_addr.height - a.play_addr.width * a.play_addr.height)
      || (b.bit_rate - a.bit_rate) || ((a.is_h265 ?? 0) - (b.is_h265 ?? 0)));
  const sources = [];
  const https = u => String(u).replace(/^http:/, 'https:');
  for (const r of rates) for (const u of r.play_addr.url_list) sources.push({ url: https(u), label: `${Math.min(r.play_addr.width, r.play_addr.height)}P` });
  for (const u of v.play_addr?.url_list ?? []) sources.push({ url: https(u), label: '默认档' });
  const media = sources.filter(s => mediaAllowed(s.url));
  if (!media.length) throw new UserError('这条视频没找到下载地址');
  log(`抖音 ${id}：${rates.length} 档，最高 ${rates[0]?.play_addr?.width}x${rates[0]?.play_addr?.height} ${rates[0]?.bit_rate}`);
  return {
    platform: 'douyin', id,
    title: clean(item.item_title) || cut(clean(item.desc), 60) || '抖音视频',
    author: item.author?.nickname ?? '',
    cover: v.cover?.url_list?.[0] ?? v.origin_cover?.url_list?.[0] ?? null,
    referer: 'https://www.douyin.com/',
    kind: 'video',
    duration: douyinSeconds(item),
    parts: [{ kind: 'video+audio', sources: media }],
    notes: [],
  };
}

// 抖音图文：images[].url_list 是不带水印的图（download_url_list 带水印，不用），先要 JPEG 那个地址；
// 实况图（images[].video）带上它的视频。
function douyinImages(item, id) {
  const https = u => String(u).replace(/^http:/, 'https:');
  const all = item.images.map(im => {
    const urls = [...(im.url_list ?? [])].map(https).sort((a, b) => (/jpe?g/i.test(b) ? 1 : 0) - (/jpe?g/i.test(a) ? 1 : 0));
    const v = im.video;
    const live = v ? [...(v.bit_rate ?? []).flatMap(r => r.play_addr?.url_list ?? []), ...(v.play_addr?.url_list ?? [])].map(https) : [];
    return {
      sources: urls.map(url => ({ url, label: '原图' })).filter(x => mediaAllowed(x.url)),
      live: live.map(url => ({ url, label: '实况' })).filter(x => mediaAllowed(x.url)),
    };
  });
  const images = all.filter(x => x.sources.length).slice(0, maxImages);
  if (!images.length) throw new UserError('这条图文的图片地址用不了');
  return {
    platform: 'douyin', id,
    title: clean(item.item_title) || cut(clean(item.desc), 60) || '抖音图文',
    author: item.author?.nickname ?? '',
    cover: images[0].sources[0].url,
    referer: 'https://www.douyin.com/',
    kind: 'images', images, notes: skippedNote(all, images),
  };
}

// ---------- B 站 ----------
const biliCodec = c => c.startsWith('hev') || c.startsWith('hvc') ? 0 : c.startsWith('avc') ? 1 : 2;   // 同一档先要 HEVC（苹果设备都能放），AV1 最后
export const biliQualities = { 127: '8K', 126: '杜比视界', 125: 'HDR', 120: '4K', 116: '1080P60', 112: '1080P+', 80: '1080P', 74: '720P60', 64: '720P', 32: '480P', 16: '360P' };

async function bilibili(id, p, cookies, log, signal) {
  const cookieSet = cookies.pairs('bilibili').length > 0;
  const got = await withPage(cookies.forBrowser('bilibili'), async page => {
    await page.goto(`https://www.bilibili.com/video/${id}/?p=${p}`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await page.waitForFunction(() => window.__INITIAL_STATE__?.videoData?.cid, null, { timeout: 20_000 }).catch(() => {});
    return page.evaluate(async p => {
      const data = window.__INITIAL_STATE__?.videoData;
      if (!data) return { missing: true, title: document.title };
      const part = data.pages?.[p - 1] ?? data.pages?.[0];
      const cid = part?.cid ?? data.cid;
      let play = null;
      try {
        const q = new URLSearchParams({ bvid: data.bvid, cid, qn: 127, fnval: 4048, fnver: 0, fourk: 1 });
        play = await (await fetch(`https://api.bilibili.com/x/player/playurl?${q}`, { credentials: 'include' })).json();
      } catch {}
      if (play?.code !== 0 || !play?.data) play = window.__playinfo__ ?? null;
      return { upower: !!data.is_upower_exclusive, title: data.title, part: data.pages?.length > 1 ? part?.part : null, pic: data.pic, owner: data.owner?.name, bvid: data.bvid, play: play?.data ?? null, code: play?.code };
    }, p);
  }, { signal });
  if (got.missing) throw new UserError('B 站页面没读到视频，可能被删了、是番剧或者要登录');
  const play = got.play;
  // 12-06：言言抱枕的「圆圆脸」是充电专属（播放接口回 87008），小号没充电看不了，不绕
  if (!play && (got.upower || got.code === 87008)) throw new UserError('这条是 UP 主的「充电专属」视频，要给 UP 主充过电的账号才能看，下不了');
  if (!play) throw new UserError('B 站没给播放地址，稍后再试；要高清得先在设置里贴 B 站 Cookie');
  const best = Math.max(...(play.accept_quality ?? [play.quality]));
  const notes = [];
  let parts, quality;
  if (play.dash?.video?.length) {
    const videos = [...play.dash.video].sort((a, b) => (b.id - a.id) || (biliCodec(a.codecs) - biliCodec(b.codecs)) || (b.bandwidth - a.bandwidth));
    const top = videos[0];
    const sameTop = videos.filter(x => x.id === top.id && x.codecs === top.codecs);
    const audio = [...(play.dash.audio ?? [])].sort((a, b) => b.bandwidth - a.bandwidth)[0];
    quality = top.id;
    const urls = x => [x.baseUrl ?? x.base_url, ...(x.backupUrl ?? x.backup_url ?? [])].filter(Boolean).map(url => ({ url: url.replace(/^http:/, 'https:'), label: biliQualities[x.id] ?? `${x.height}P` }));
    parts = [{ kind: 'video', sources: sameTop.flatMap(urls).filter(s => mediaAllowed(s.url)) }];
    if (audio) parts.push({ kind: 'audio', sources: urls(audio).filter(s => mediaAllowed(s.url)) });
  } else if (play.durl?.length === 1) {
    quality = play.quality;
    parts = [{ kind: 'video+audio', sources: [play.durl[0].url, ...(play.durl[0].backup_url ?? [])].map(url => ({ url: url.replace(/^http:/, 'https:'), label: biliQualities[quality] ?? '' })).filter(s => mediaAllowed(s.url)) }];
  } else {
    throw new UserError('这条视频是分段的老格式，暂时不支持');
  }
  if (parts.some(x => !x.sources.length)) throw new UserError('B 站给的下载地址用不了');
  if (quality < best) {
    const have = biliQualities[quality] ?? quality, top = biliQualities[best] ?? best;
    notes.push(cookieSet ? `只下到 ${have}，这条最高 ${top}（需大会员）` : `未贴 B 站 Cookie，只下到 ${have}（最高 ${top}）`);
  }
  log(`B站 ${id} p${p}：拿到 ${biliQualities[quality] ?? quality}，最高 ${biliQualities[best] ?? best}`);
  return {
    platform: 'bilibili', id: got.bvid ?? id,
    title: [clean(got.title), got.part ? clean(got.part) : ''].filter(Boolean).join(' · ') || 'B站视频',
    author: got.owner ?? '',
    cover: got.pic ? got.pic.replace(/^\/\//, 'https://').replace(/^http:/, 'https:') : null,
    referer: 'https://www.bilibili.com/',
    kind: 'video', parts, notes,
  };
}

export async function readCapped(response, limit) {
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) { reader.cancel().catch(() => {}); throw new UserError('平台页面太大，读不了'); }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// ---------- 微博 ----------
// 无头浏览器打开 weibo.com（它会自己先办访客身份，不用登录），在页面里请求公开的 /ajax/statuses/show。
// 视频：playback_list 里按分辨率、码率挑最高（不登录一般到 720P，作者传得更高的要贴微博 Cookie）；
// 图片：pic_infos[].largest 是原图；实况照片（livephoto）和动图带视频的另下视频；转发的微博用原微博的内容。
async function weibo(id, cookies, log, signal) {
  const got = await withPage(cookies.forBrowser('weibo'), async page => {
    await page.goto('https://weibo.com/', { waitUntil: 'domcontentloaded', timeout: 30_000 });
    for (let i = 0; i < 8; i++) {
      // 访客身份办好之前接口会跳去登录页；等一会儿再试
      const result = await page.evaluate(async id => {
        try {
          const r = await fetch(`/ajax/statuses/show?id=${encodeURIComponent(id)}&locale=zh-CN&isGetLongText=true`, { credentials: 'include' });
          const text = await r.text();
          try { return { json: JSON.parse(text) }; } catch { return { notJson: true }; }
        } catch { return { notJson: true }; }
      }, id).catch(() => ({ notJson: true }));
      if (!result.notJson) return result.json;
      await page.waitForTimeout(2500);
    }
    return null;
  }, { signal });
  if (!got) throw new UserError('微博没给出这条的内容，稍后再试');
  if (got.ok !== 1 && !got.idstr) throw new UserError('这条微博不存在、被删了，或者要登录才能看');
  const post = (got.page_info || got.pic_infos || got.mix_media_info) ? got : (got.retweeted_status ?? got);
  const title = cut(clean(post.text_raw ?? '') || clean(got.text_raw ?? ''), 60) || '微博';
  const author = post.user?.screen_name ?? got.user?.screen_name ?? '';
  const https = u => String(u ?? '').replace(/^\/\//, 'https://').replace(/^http:/, 'https:');
  const videoSources = mi => {
    const list = (mi?.playback_list ?? []).map(p => p.play_info).filter(p => p?.url && /mp4|m3u8/.test(p.type ?? p.url) && !/\.m3u8/.test(p.url))
      .sort((a, b) => ((b.width ?? 0) * (b.height ?? 0) - (a.width ?? 0) * (a.height ?? 0)) || ((b.bitrate ?? 0) - (a.bitrate ?? 0)))
      .map(p => ({ url: https(p.url), label: p.height ? `${Math.min(p.width, p.height)}P` : '' }));
    for (const key of ['mp4_1080p_mp4', 'mp4_720p_mp4', 'hevc_mp4_720p', 'mp4_hd_url', 'mp4_hd_mp4', 'mp4_sd_url', 'stream_url_hd', 'stream_url']) {
      if (mi?.[key]) list.push({ url: https(mi[key]), label: key.includes('1080') ? '1080P' : key.includes('720') ? '720P' : '' });
    }
    return list.filter(x => mediaAllowed(x.url));
  };
  // 视频微博
  if (post.page_info?.object_type === 'video' || post.page_info?.type === 'video' || post.page_info?.media_info?.playback_list) {
    const sources = videoSources(post.page_info.media_info);
    if (!sources.length) throw new UserError('这条微博的视频地址用不了');
    log(`微博 ${id}：视频，最高 ${sources[0].label}`);
    return {
      platform: 'weibo', id: post.mblogid ?? id, title, author,
      cover: https(post.page_info.page_pic?.url ?? post.page_info.pic_info?.pic_big?.url ?? post.page_info.media_info?.big_pic_info?.pic_big?.url ?? post.page_info.media_info?.cover_image?.url ?? '') || null,
      referer: 'https://weibo.com/', kind: 'video',
      parts: [{ kind: 'video+audio', sources }],
      notes: [],
    };
  }
  // 图片 / 图片和视频混合
  const picOf = p => {
    const big = p?.largest?.url ?? p?.mw2000?.url ?? p?.large?.url ?? p?.original?.url;
    const sources = [big, p?.mw2000?.url, p?.large?.url].filter(Boolean).map(u => ({ url: https(u), label: '原图' }));
    const liveUrl = p?.video ?? p?.video_hd;
    return { sources: [...new Map(sources.map(x => [x.url, x])).values()].filter(x => mediaAllowed(x.url)), live: liveUrl ? [{ url: https(liveUrl), label: '实况' }].filter(x => mediaAllowed(x.url)) : [] };
  };
  let all = [];
  if (post.mix_media_info?.items?.length) {
    for (const item of post.mix_media_info.items) {
      if (item.type === 'pic') all.push(picOf(item.data));
      else if (item.type === 'video') {
        // 混在图里的视频：当成这一格的「实况」存（封面图 + 视频）
        const cover = item.data?.page_pic?.url ?? item.data?.media_info?.cover_image?.url;
        all.push({ sources: cover ? [{ url: https(cover), label: '封面' }].filter(x => mediaAllowed(x.url)) : [], live: videoSources(item.data?.media_info) });
      }
    }
  } else if (post.pic_infos) {
    const order = post.pic_ids?.length ? post.pic_ids : Object.keys(post.pic_infos);
    all = order.map(pid => picOf(post.pic_infos[pid]));
  }
  if (!all.length) throw new UserError('这条微博里没有视频也没有图片');
  const images = all.filter(x => x.sources.length).slice(0, maxImages);
  if (!images.length) throw new UserError('这条微博的图片地址用不了');
  const notes = skippedNote(all, images);
  if ((post.pic_num ?? 0) > all.length) notes.push(`这条有 ${post.pic_num} 张，微博只给了 ${all.length} 张`);
  log(`微博 ${id}：${images.length} 张图`);
  return {
    platform: 'weibo', id: post.mblogid ?? id, title, author, cover: images[0].sources.at(-1).url,
    referer: 'https://weibo.com/', kind: 'images', images, notes,
  };
}

// 小红书页面里是 JS 对象（有 undefined），换成 null 再当 JSON 读
export function parseState(html, name) {
  const at = html.indexOf(name + '=');
  if (at < 0) return null;
  const end = html.indexOf('</script>', at);
  if (end < 0) return null;
  const text = html.slice(at + name.length + 1, end).trim().replace(/;$/, '').replace(/\bundefined\b/g, 'null').replace(/new Set\(\[([^\]]*)\]\)/g, '[$1]');
  try { return JSON.parse(text); } catch { return null; }
}

function clean(text) {
  // 去掉 #话题、小红书的 [话题] 标记、微博成对的 #话题#（12-06：微博「#话题#【#话题#】正文」不带空格，整段都被当话题删光了）；去完是空的就算没标题
  return typeof text === 'string' ? text.replace(/#[^#\s]+\[话题\]#/g, '').replace(/#[^#\n]{1,40}#/g, '').replace(/【\s*】/g, '').replace(/#\S+/g, '').replace(/https?:\/\/\S+/g, '').replace(/[\u200b-\u200f\ufeff]/g, '').replace(/\s+/g, ' ').trim() : '';
}

export { desktopUA };
