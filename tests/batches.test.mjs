import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Batches } from '../server/batches.mjs';

// 假的下载队列：每条直接「下好」；had 里的当成以前下过、已经存进手机
function fakeJobs(dir, had = new Set()) {
  const jobs = new Map();
  for (const k of had) jobs.set(k, { id: k, key: k, status: 'done', phoneSaved: Date.now(), kind: 'video', file: { name: 'x', size: 1 } });
  const calls = [];
  const add = async (url, { key, maxSeconds }, plan) => {
    if (jobs.has(key)) return { duplicate: true };
    calls.push({ key, plan: !!plan, maxSeconds });
    await writeFile(join(dir, key.replace(':', '_')), 'x'.repeat(500));
    jobs.set(key, { id: key, key, status: 'done', kind: 'video', file: { name: key, size: 500 } });
    return { job: { id: key } };
  };
  return {
    calls,
    addAndSave: (url, opts) => add(url, opts, null),
    addPlanAndSave: (url, plan, opts) => add(url, opts, plan),
    findByKey: k => jobs.get(k) ?? null,
    filesOf: () => [], markArchived: async () => true, retry: () => false,
  };
}
const cookies = { pairs: () => [{ name: 'a', value: 'b' }], forBrowser: () => [] };
const until = async (cond, ms = 4000) => { for (let i = 0; i < ms / 20 && !cond(); i++) await new Promise(r => setTimeout(r, 20)); };

test('整个主页：一页页读、全部交给下载；以前下过的不重下；图文也下；存手机的留给 App', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vgb-'));
  const jobs = fakeJobs(dir, new Set(['bilibili:BV2']));
  const list = async (platform, target, c, { onPage }) => {
    await onPage([{ id: 'BV1', url: 'u1', title: '一' }, { id: 'BV2', url: 'u2', title: '二' }], { name: 'UP主', total: 4 });
    await onPage([{ id: 'BV3', url: 'u3', title: '三' }, { id: 'BV1', url: 'u1', title: '一' }, { id: 'IMG', url: 'u4', title: '图', type: 'images' }], { name: 'UP主', total: 4 });
  };
  const batches = await new Batches(dir, jobs, cookies, { identify: async () => ({ platform: 'bilibili', target: '123' }), list }).load();
  try {
    await batches.create({ text: '123', dest: 'phone' });
    await assert.rejects(batches.create({ text: '123', dest: 'phone' }), /已经在下了/);
    await until(() => batches.view[0]?.listing === 'done' && batches.view[0].waiting === 0 && batches.view[0].done === 3);
    const v = batches.view[0];
    assert.equal(v.name, 'UP主');
    assert.equal(v.found, 4);
    assert.equal(v.done, 3);
    assert.equal(v.had, 1);
    assert.equal(v.skipped, 0);
    assert.deepEqual(jobs.calls.map(c => c.key).sort(), ['bilibili:BV1', 'bilibili:BV3', 'bilibili:IMG']);
    assert.equal(jobs.calls[0].maxSeconds, null);
  } finally {
    await batches.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test('整个主页：抖音交给 Chrome 插件读；带地址下；超过 5 分钟的视频跳过、图文照下；暂停后插件停下', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vgbd-'));
  const jobs = fakeJobs(dir);
  const sec = 'MS4wLjABAAAAauthor';
  const batches = await new Batches(dir, jobs, cookies, { identify: async () => ({ platform: 'douyin', target: sec }), list: async () => { throw new Error('抖音不该由网站读'); } }).load();
  const aweme = (n, extra = {}) => ({ aweme_id: String(7100000000000000000n + BigInt(n)), desc: `第${n}条`, author: { nickname: '作者' }, video: { duration: 30_000, bit_rate: [{ play_addr: { url_list: [`https://v26-web.douyinvod.com/${n}.mp4`], width: 1080, height: 1920 } }] }, ...extra });
  try {
    const id = await batches.create({ text: 'https://www.douyin.com/user/' + sec, dest: 'phone' });
    const poll = await batches.importDouyin({ poll: true, items: [] });
    assert.equal(poll.task.batchId, id);
    assert.equal(poll.task.secUid, sec);
    const long = aweme(2); long.video.duration = 400_000;
    const r = await batches.importDouyin({ batchId: id, name: '作者', items: [aweme(1), long, aweme(3, { images: [{ url_list: ['https://p3.douyinpic.com/a.jpg'] }] })], cursor: 99, end: true });
    assert.ok(r.ok);
    await until(() => batches.view[0].done === 2);
    const v = batches.view[0];
    assert.equal(v.name, '作者');
    assert.equal(v.skipped, 1);
    assert.equal(v.listing, 'done');
    assert.equal(jobs.calls[0].plan, true);
    assert.equal(jobs.calls[0].maxSeconds, 300);
    assert.equal((await batches.importDouyin({ poll: true, items: [] })).task, null);
    // 暂停的不再派给插件
    await batches.pause(id, true);
    assert.equal((await batches.importDouyin({ batchId: id, items: [] })).paused, true);
  } finally {
    await batches.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test('认微博主页：/u/编号、/编号、m.weibo.cn 的 u 和 profile', async () => {
  const { identifyProfile } = await import('../server/listing.mjs');
  for (const t of ['https://weibo.com/u/2803301701', 'https://weibo.com/2803301701', 'https://m.weibo.cn/u/2803301701', 'https://m.weibo.cn/profile/2803301701?from=x']) {
    assert.deepEqual(await identifyProfile(t), { platform: 'weibo', target: '2803301701' }, t);
  }
  await assert.rejects(identifyProfile('https://weibo.com/2803301701/RuJbM7goW'), /不是主页链接/);
});
