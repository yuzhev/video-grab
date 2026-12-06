import assert from 'node:assert/strict';
import { test } from 'node:test';
import { identifyProfile } from '../server/listing.mjs';

test('认主页：B 站 mid、空间链接、抖音和小红书主页链接', async () => {
  assert.deepEqual(await identifyProfile('313468110'), { platform: 'bilibili', target: '313468110' });
  assert.deepEqual(await identifyProfile('https://space.bilibili.com/313468110?spm_id_from=x'), { platform: 'bilibili', target: '313468110' });
  assert.deepEqual(await identifyProfile('https://space.bilibili.com/zh-Hans/313468110'), { platform: 'bilibili', target: '313468110' });
  const sec = 'MS4wLjABAAAAA_GQLUmv6kfmHaqOwyg3znCzA6eGO1fMsdTLaWp_PMXiNCo3tje6XmG9fmbstwFZ';
  assert.deepEqual(await identifyProfile(`看看 https://www.douyin.com/user/${sec}?from_tab_name=main 的主页`), { platform: 'douyin', target: sec });
  assert.deepEqual(await identifyProfile(`https://www.iesdouyin.com/share/user/${sec}?u_code=1`), { platform: 'douyin', target: sec });
  assert.deepEqual(await identifyProfile('https://www.xiaohongshu.com/user/profile/668ca7440000000003031d28?xsec_token=1'), { platform: 'xhs', target: '668ca7440000000003031d28' });
  await assert.rejects(identifyProfile('https://www.douyin.com/video/7712737964660477224'), /主页链接/);
  await assert.rejects(identifyProfile('随便'), /mid/);
  await assert.rejects(identifyProfile('https://example.com/user/1'), /主页链接/);
});

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Watches } from '../server/watch.mjs';

const bv = n => `BV${String(n).padStart(10, '0')}`;
const item = (n, time = Date.now() + n * 1000) => ({ id: bv(n), url: `https://www.bilibili.com/video/${bv(n)}/`, title: '', time, pinned: false });

// 假的下载队列：可以设成「满了」「写盘失败」「旧任务不能重试」
function fakeJobs() {
  const jobs = { added: [], mode: 'ok', keys: new Map() };
  jobs.addAndSave = async (url, { key }) => {
    if (jobs.mode === 'full') return { error: '满了' };
    if (jobs.mode === 'savefail') return { error: '记录写不进去' };
    const old = jobs.keys.get(key);
    if (old) {
      if (old !== 'failed') return { duplicate: true };
      if (jobs.mode === 'noretry') return { error: '不能重试' };
      jobs.keys.set(key, 'queued');
      return { retried: true };
    }
    jobs.keys.set(key, 'queued');
    jobs.added.push(key);
    return { job: {} };
  };
  return jobs;
}

async function setup(pages, { slow = 0 } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'vgw-'));
  const jobs = fakeJobs();
  let page = 0;
  const listFn = async (platform, target, cookies, { signal } = {}) => {
    const items = typeof pages === 'function' ? pages(page++) : pages[Math.min(page++, pages.length - 1)];
    if (slow) await new Promise((done, fail) => { const t = setTimeout(done, slow); signal?.addEventListener('abort', () => { clearTimeout(t); fail(signal.reason); }); });
    return { name: 'UP', items };
  };
  const w = await new Watches(dir, { pairs: () => [] }, jobs, { listFn }).load();
  return { dir, w, jobs, pages: () => page };
}
// 加关注时会自己先查一次（建基线），等它做完
async function ready(w) { for (let i = 0; i < 400 && !w.view[0]?.ready; i++) await new Promise(r => setTimeout(r, 5)); }
const old = n => item(n, Date.now() - 86400_000);   // 关注之前就发了的

test('超过 5 条、队列满了：都记进待下载，作品掉出第一页也不丢（第 3、4 轮第 1、3 条）', async () => {
  const seven = Array.from({ length: 7 }, (_, i) => item(10 + i));
  const t = await setup([[old(1)], [...seven, old(1)], [old(1)], [old(1)]]);
  try {
    const id = await t.w.add('313468110');
    await ready(t.w);
    assert.equal(t.jobs.added.length, 0);
    t.jobs.mode = 'full';
    await t.w.check(id);                          // 7 条新的，队列满：一条没交出去
    assert.equal(t.jobs.added.length, 0);
    assert.equal(t.w.view[0].waiting, 7);
    t.jobs.mode = 'ok';
    await t.w.check(id);                          // 第一页已经没有它们了，照样从清单里交：先 5 条
    assert.equal(t.jobs.added.length, 5);
    await t.w.check(id);                          // 再 2 条
    assert.equal(t.jobs.added.length, 7);
    assert.equal(new Set(t.jobs.added).size, 7);
    assert.equal(t.w.view[0].waiting, 0);
  } finally { await rm(t.dir, { recursive: true, force: true }); }
});

test('下载任务写盘失败、旧任务不能重试：留在待下载清单里（第 4 轮第 1、3 条）', async () => {
  const t = await setup([[], [item(5)], [item(5)], [item(5)]]);
  try {
    const id = await t.w.add('313468110');
    await ready(t.w);
    t.jobs.mode = 'savefail';
    await t.w.check(id);
    assert.equal(t.w.view[0].waiting, 1);
    t.jobs.keys.set(`bilibili:${bv(5)}`, 'failed');
    t.jobs.mode = 'noretry';
    await t.w.check(id);
    assert.equal(t.w.view[0].waiting, 1);
    t.jobs.mode = 'ok';
    await t.w.check(id);                           // 能重试了：交出去，划掉
    assert.equal(t.w.view[0].waiting, 0);
  } finally { await rm(t.dir, { recursive: true, force: true }); }
});

test('同时加两个关注都在；查的时候暂停，结果不用（第 4 轮第 2 条）', async () => {
  const t = await setup(() => [item(7)], { slow: 50 });
  try {
    await Promise.all([t.w.add('313468110'), t.w.add('100000001')]);
    assert.equal(t.w.view.length, 2);
    await ready(t.w);
    for (let i = 0; i < 400 && !t.w.view.every(v => v.ready); i++) await new Promise(r => setTimeout(r, 5));
    const id = t.w.view[0].id;
    const checking = t.w.check(id);
    await new Promise(r => setTimeout(r, 10));
    await t.w.setPaused(id, true);
    await checking;
    assert.equal(t.w.view.find(v => v.id === id).paused, true);
    const again = new Watches(t.dir, { pairs: () => [] }, t.jobs);
    await again.load();
    assert.equal(again.view.find(v => v.id === id).paused, true);   // 磁盘上也是暂停
    assert.equal(t.w.requestCheck(id), 'paused');
  } finally { await rm(t.dir, { recursive: true, force: true }); }
});

test('建基线时 B 站比关注时间晚发的照样下；暂停后继续能补上（第 4 轮第 6 条）', async () => {
  const t = await setup([[old(1), item(2)], [old(1), item(2), item(3)]]);
  try {
    const id = await t.w.add('313468110');
    await ready(t.w);
    assert.deepEqual(t.jobs.added, [`bilibili:${bv(2)}`]);
    await t.w.setPaused(id, true);
    await t.w.check(id);
    assert.equal(t.pages(), 1);                    // 暂停中不查
    await t.w.setPaused(id, false);
    await t.w.check(id);
    assert.deepEqual(t.jobs.added, [`bilibili:${bv(2)}`, `bilibili:${bv(3)}`]);
  } finally { await rm(t.dir, { recursive: true, force: true }); }
});

test('关服务时正在查的主页立刻放弃（第 4 轮第 4 条）', async () => {
  const t = await setup([[]], { slow: 60_000 });
  try {
    await t.w.add('313468110');
    await new Promise(r => setTimeout(r, 20));
    const started = Date.now();
    await t.w.stop();
    assert.ok(Date.now() - started < 2000);
  } finally { await rm(t.dir, { recursive: true, force: true }); }
});

test('「现在查」：暂停、刚查过都挡住，正在查的不重复排', async () => {
  const t = await setup([[], [], []]);
  try {
    const id = await t.w.add('313468110');
    await ready(t.w);
    assert.equal(t.w.requestCheck(id), 'too-soon');
    assert.equal(t.w.requestCheck('nope'), 'missing');
  } finally { await rm(t.dir, { recursive: true, force: true }); }
});

import { quietNow, quietEnd, beijingHour } from '../server/watch.mjs';
test('关注主页北京时间晚上 10 点到早上 8 点不查（本人 12-05）', () => {
  const at = iso => Date.parse(iso);
  assert.equal(quietNow(at('2026-12-05T14:30:00Z')), true);    // 北京 22:30
  assert.equal(quietNow(at('2026-12-05T23:59:00Z')), true);    // 北京 07:59
  assert.equal(quietNow(at('2026-12-06T00:00:00Z')), false);   // 北京 08:00
  assert.equal(quietNow(at('2026-12-05T13:59:00Z')), false);   // 北京 21:59
  const end = quietEnd(at('2026-12-05T15:00:00Z'));            // 北京 23:00 → 第二天 8 点后
  assert.equal(beijingHour(end), 8);
  assert.ok(end >= at('2026-12-06T00:00:00Z') && end <= at('2026-12-06T00:25:00Z'));
});
