import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findLink, identify, mediaAllowed } from '../server/platforms.mjs';
import { identifyProfile } from '../server/listing.mjs';
import { tweetsIn, xPlan } from '../server/x.mjs';

test('X：认帖子链接和主页链接', async () => {
  assert.equal(findLink('看这个 https://x.com/NASA/status/2128596701346767117?s=46 哈'), 'https://x.com/NASA/status/2128596701346767117?s=46');
  assert.deepEqual(identify('https://twitter.com/NASA/status/2128596701346767117/video/1'), { platform: 'x', id: '2128596701346767117', short: false });
  assert.deepEqual(identify('https://x.com/i/status/2128596701346767117'), { platform: 'x', id: '2128596701346767117', short: false });
  assert.throws(() => identify('https://x.com/NASA'), /不是 X 帖子/);
  assert.deepEqual(await identifyProfile('https://x.com/NASA/media'), { platform: 'x', target: 'NASA' });
  await assert.rejects(identifyProfile('https://x.com/home'), /不是主页链接/);
  assert.ok(mediaAllowed('https://video.twimg.com/amplify_video/1/vid/avc1/1080x1920/a.mp4'));
  assert.ok(!mediaAllowed('https://evil.twimg.com.example.com/a.mp4'));
});

const tweet = (id, media, extra = {}) => ({ __typename: 'Tweet', rest_id: id, core: { user_results: { result: { core: { screen_name: 'NASA', name: 'NASA' } } } }, legacy: { full_text: '你好 https://t.co/abc', extended_entities: { media }, ...extra } });
const video = { type: 'video', media_url_https: 'https://pbs.twimg.com/ext_tw_video_thumb/1/pu/img/a.jpg', original_info: { width: 1080, height: 1920 }, video_info: { duration_millis: 30000, variants: [
  { content_type: 'application/x-mpegURL', url: 'https://video.twimg.com/a.m3u8' },
  { content_type: 'video/mp4', bitrate: 832000, url: 'https://video.twimg.com/low.mp4' },
  { content_type: 'video/mp4', bitrate: 10368000, url: 'https://video.twimg.com/high.mp4' }] } };
const photo = { type: 'photo', media_url_https: 'https://pbs.twimg.com/media/ABC.jpg' };

test('X：从页面数据里挑出带媒体的帖子，视频要码率最高的 mp4，图片要原图', () => {
  const all = tweetsIn({ data: { x: [tweet('1', [video]), { __typename: 'TweetWithVisibilityResults', tweet: tweet('2', [photo, photo]) }, tweet('3', [photo], { retweeted_status_result: {} })] } });
  assert.deepEqual([...all.keys()].sort(), ['1', '2', '3']);
  assert.equal(all.get('3').retweet, true);
  const v = xPlan(all.get('1'));
  assert.equal(v.kind, 'video');
  assert.equal(v.title, '你好');
  assert.equal(v.duration, 30);
  assert.equal(v.parts[0].sources[0].url, 'https://video.twimg.com/high.mp4');
  const p = xPlan(all.get('2'));
  assert.equal(p.kind, 'images');
  assert.equal(p.images.length, 2);
  assert.equal(p.images[0].sources[0].url, 'https://pbs.twimg.com/media/ABC?format=jpg&name=orig');
});
