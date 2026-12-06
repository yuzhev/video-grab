import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { noteLikeSelector } from '../server/xhs-likes.mjs';

// 12-05：评论区每条评论也有 .interactions .like-wrapper，排在笔记红心前面，曾点到第一条评论的点赞上
test('取消点赞只选笔记底部互动栏的红心，不选评论的', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="comment-inner-container"><div class="right"><div class="info"><div class="interactions">
        <div class="like"><span class="like-wrapper like-active" id="c1">62</span></div></div></div></div></div>
      <div class="comment-inner-container"><div class="interactions"><span class="like-wrapper like-active" id="c2">42</span></div></div>
      <div class="input-box"><div class="interact-container"><div class="buttons engage-bar-style"><div class="left">
        <span class="like-wrapper like-active" id="note">4550</span></div></div></div></div>`);
    assert.equal(await page.locator(noteLikeSelector).count(), 1);
    assert.equal(await page.locator(noteLikeSelector).first().getAttribute('id'), 'note');
  } finally { await browser.close(); }
});

import { readFileSync } from 'node:fs';
test('「点到评论」只看评论点赞的请求，加载评论列表不算（12-05 误判停下）', () => {
  const src = readFileSync(new URL('../server/xhs-likes.mjs', import.meta.url), 'utf8');
  const rule = src.match(/const wrongClick = seen\.some\(u => (\/.+\/)\.test\(u\)\)/)[1];
  const re = eval(rule);
  assert.ok(!re.test('https://edith.rednote.com/api/sns/web/v2/comment/page?note_id=1'));
  assert.ok(re.test('https://edith.rednote.com/api/sns/web/v1/comment/like'));
  assert.ok(re.test('https://edith.rednote.com/api/sns/web/v1/comment/dislike'));
});
