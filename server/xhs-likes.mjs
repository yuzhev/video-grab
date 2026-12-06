// 小红书「点赞」清理（本人 2026-12-05：「把我主页点赞的视频/图文，全部下载一遍，然后再取消点赞」；
// 账号是设置里贴的小红书 Cookie；下完一条、校验过，才取消这一条；每取消一条随机等 8～15 秒，每 30 条歇 3～5 分钟）。
// 这里只管跟小红书打交道：读自己点过赞的列表、取消某一条的点赞。都在无头浏览器里像人一样点页面，不自己拼接口。
import { withPage } from './browser.mjs';
import { UserError, cut } from './platforms.mjs';

const site = 'https://www.rednote.com';
const cookiesFor = cookies => cookies.forBrowser('xhs', '.rednote.com');

// 读自己的账号和点过赞的全部笔记（一直往下滚到小红书说没有更多）
export async function listLiked(cookies, { signal, onProgress = () => {} } = {}) {
  if (!cookies.pairs('xhs').length) throw new UserError('先在设置里贴小红书的 Cookie');
  return withPage(cookiesFor(cookies), async page => {
    let me = null;
    const pages = [];
    page.on('response', async r => {
      let u;
      try { u = new URL(r.url()); } catch { return; }
      if (!/(^|\.)rednote\.com$|(^|\.)xiaohongshu\.com$/.test(u.hostname)) return;
      if (u.pathname === '/api/sns/web/v2/user/me') { try { const j = await r.json(); if (j?.data?.user_id) me = { id: j.data.user_id, name: j.data.nickname, redId: j.data.red_id }; } catch {} }
      if (u.pathname === '/api/sns/web/v1/note/like/page') { try { pages.push(await r.json()); } catch { pages.push({ bad: r.status() }); } }
    });
    await page.goto(`${site}/explore`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    for (let i = 0; i < 20 && !me; i++) await page.waitForTimeout(500);
    if (!me) throw new UserError('小红书 Cookie 没登上（可能失效了），去设置里重贴');
    await page.goto(`${site}/user/profile/${me.id}`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await page.waitForTimeout(3000);
    await page.getByText('点赞', { exact: true }).first().click({ timeout: 15_000 });
    let quiet = 0, lastCount = -1;
    for (let i = 0; i < 400; i++) {
      if (signal?.aborted) throw signal.reason;
      await page.waitForTimeout(2000);
      const last = pages.at(-1);
      if (last?.bad || (last && last.code !== 0 && last.success !== true)) throw new UserError(`小红书拒了读取点赞列表（${last.code ?? last.bad} ${last.msg ?? ''}），稍后再试`);
      if (last?.data && last.data.has_more === false) break;
      const count = pages.reduce((s, p) => s + (p.data?.notes?.length ?? 0), 0);
      onProgress(count);
      quiet = count === lastCount ? quiet + 1 : 0;
      lastCount = count;
      if (quiet >= 8) throw new UserError('点赞列表一直加载不出来，稍后再试');
      await page.mouse.wheel(0, 4000);
    }
    const seen = new Set();
    const notes = [];
    for (const n of pages.flatMap(p => p.data?.notes ?? [])) {
      if (!/^[0-9a-f]{24}$/.test(n.note_id ?? '') || seen.has(n.note_id)) continue;
      seen.add(n.note_id);
      notes.push({ id: n.note_id, token: n.xsec_token ?? '', type: n.type === 'video' ? 'video' : 'images', title: cut(n.display_title, 60), author: n.user?.nickname ?? n.user?.nick_name ?? '' });
    }
    return { me, notes };
  }, { signal, timeoutMs: 15 * 60_000 });
}

// 笔记自己的点赞按钮（底部互动栏）；评论区的点赞在 .comment… .interactions 里，不能选到
export const noteLikeSelector = '.interact-container .like-wrapper';

export const noteUrl = n => `https://www.xiaohongshu.com/explore/${n.id}?xsec_token=${encodeURIComponent(n.token)}&xsec_source=pc_like`;

// 取消一条的点赞：打开笔记，点下面互动栏里那个红心，等小红书回「成功」。返回 'unliked' | 'already'
export async function unlike(cookies, note, { signal } = {}) {
  return withPage(cookiesFor(cookies), async page => {
    const seen = [];
    const result = new Promise(done => {
      page.on('response', async r => {
        const u = r.url();
        if (!/\/api\/sns\/web\/v\d\/(note|comment)\//.test(u)) return;
        seen.push(u);
        if (!u.includes('/note/dislike')) return;
        try { done(await r.json()); } catch { done({ bad: r.status() }); }
      });
    });
    await page.goto(`${site}/explore/${note.id}?xsec_token=${encodeURIComponent(note.token)}&xsec_source=pc_like`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    if (/captcha|website-login/.test(page.url())) throw new UserError('小红书要求做安全验证（滑块），先停下了');
    // 只认笔记底部互动栏里的那个红心（12-05：评论区每条评论也有 .interactions .like-wrapper，曾点到第一条评论的点赞上）
    const buttons = page.locator('.interact-container .engage-bar-style .like-wrapper, .interact-container .like-wrapper');
    await buttons.first().waitFor({ timeout: 20_000 }).catch(() => { throw new UserError('笔记页面没打开（可能被删了）'); });
    const button = page.locator(noteLikeSelector).first();
    if ((await page.locator(noteLikeSelector).count()) !== 1) throw new UserError('笔记页面上的点赞按钮认不准，没敢点');
    const active = await button.evaluate(el => el.classList.contains('like-active'));
    if (!active) return 'already';
    // 页面刚显示出来时点了不生效（12-05「起来，你不能在这里倒下」那条）：等它准备好再点
    await page.waitForTimeout(2000);
    await button.scrollIntoViewIfNeeded();
    await button.click();
    const reply = await Promise.race([result, new Promise(done => setTimeout(() => done({ timeout: true }), 20_000))]);
    // 只有「给评论点赞 / 取消评论点赞」才算点错；打开笔记时自动加载评论列表（/comment/page）不算（12-05 误判过一次）
    const wrongClick = seen.some(u => /\/comment\/(like|dislike)\b/.test(u));
    if (!reply.timeout && !reply.bad && (reply.code === 0 || reply.success === true)) return 'unliked';
    if (wrongClick) throw new UserError('点到了评论的点赞上，先停下了');
    if (reply.timeout) throw new UserError('点了取消点赞，小红书没回应');
    if (reply.bad || (reply.code !== 0 && reply.success !== true)) throw new UserError(`小红书拒了取消点赞（${reply.code ?? reply.bad} ${reply.msg ?? ''}）`);
    return 'unliked';
  }, { signal });
}
