// 审查第 1 轮发现的问题，改完后拦住同类错误
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { internalHost } from '../server/browser.mjs';
import { CookieStore } from '../server/cookies.mjs';
import { Jobs } from '../server/jobs.mjs';
import { cookieHost, identify, mediaAllowed, resolve } from '../server/platforms.mjs';

test('第 2 条：Cookie 只发给 https 的平台正站，短链接和 http 不给', async () => {
  assert.ok(cookieHost('https://www.xiaohongshu.com/explore/1', 'xhs'));
  assert.ok(cookieHost('https://www.rednote.com/discovery/item/1', 'xhs'));
  assert.ok(!cookieHost('http://www.xiaohongshu.com/explore/1', 'xhs'));
  assert.ok(!cookieHost('https://xhslink.com/o/1', 'xhs'));
  assert.ok(!cookieHost('https://www.xiaohongshu.com:8443/x', 'xhs'));
  const sent = [];
  const hops = { 'http://xhslink.com/o/a': 'https://www.xiaohongshu.com/discovery/item/x', 'https://www.xiaohongshu.com/discovery/item/x': 'http://www.xiaohongshu.com/plain' };
  const fakeFetch = async (url, options) => {
    sent.push([url, options.headers.Cookie ?? null]);
    return hops[url] ? { status: 302, headers: new Headers({ location: hops[url] }), body: null } : { status: 200, ok: true, headers: new Headers(), body: null };
  };
  await assert.rejects(resolve('http://xhslink.com/o/a', { cookie: 'web_session=S', fetchImpl: fakeFetch }), /不加密/);
  assert.deepEqual(sent, [['http://xhslink.com/o/a', null], ['https://www.xiaohongshu.com/discovery/item/x', 'web_session=S']]);
});

test('第 3 条：视频只走 https 默认端口；抖音编号只认数字；浏览器拦内网', () => {
  assert.ok(!mediaAllowed('http://sns-video-bd.xhscdn.com/x'));
  assert.ok(!mediaAllowed('https://sns-video-bd.xhscdn.com:8080/x'));
  assert.equal(identify('https://www.douyin.com/jingxuan?modal_id=../../x').id, null);
  for (const host of ['localhost', '127.0.0.1', '10.0.0.5', '192.168.1.72', '172.16.0.1', '100.100.1.2', '169.254.169.254', '[::1]', 'fd7a:115c::1', 'nas.local', 'box.tail1234.ts.net', 'intranet']) {
    assert.ok(internalHost(host), host);
  }
  for (const host of ['www.douyin.com', 'api.bilibili.com', '8.8.8.8', '100.128.0.1']) assert.ok(!internalHost(host), host);
});

async function jobsDir(jobsJson) {
  const dir = await mkdtemp(join(tmpdir(), 'vgj-'));
  await mkdir(join(dir, 'files'));
  if (jobsJson !== undefined) await writeFile(join(dir, 'jobs.json'), jobsJson);
  return dir;
}

test('第 4 条：重启时不删没登记的成品，只删临时文件；jobs.json 坏了一个都不删', async () => {
  const dir = await jobsDir('[]');
  try {
    for (const name of ['aaaaaaaaaaaa.mp4', 'bbbbbbbbbbbb.part0.m4s', 'cccccccccccc.mp4.merging.mp4', 'dddddddddddd.mp4']) await writeFile(join(dir, 'files', name), 'x');
    const old = new Date(Date.now() - 8 * 24 * 3600_000);
    await utimes(join(dir, 'files', 'dddddddddddd.mp4'), old, old);
    await new Jobs(dir, new CookieStore(dir)).load();
    assert.deepEqual((await readdir(join(dir, 'files'))).sort(), ['aaaaaaaaaaaa.mp4']);
  } finally { await rm(dir, { recursive: true, force: true }); }

  const broken = await jobsDir('{坏了');
  try {
    for (const name of ['aaaaaaaaaaaa.mp4', 'bbbbbbbbbbbb.part0.m4s']) await writeFile(join(broken, 'files', name), 'x');
    await new Jobs(broken, new CookieStore(broken)).load();
    assert.equal((await readdir(join(broken, 'files'))).length, 2);
  } finally { await rm(broken, { recursive: true, force: true }); }
});

test('第 4 条：任务记录里的文件名只认和任务号对得上的；文件不在了标成失败', async () => {
  const dir = await jobsDir(JSON.stringify([
    { id: 'aaaaaaaaaaaa', status: 'done', created: Date.now(), file: { name: '../account.json', size: 1 } },
    { id: 'bbbbbbbbbbbb', status: 'done', created: Date.now(), file: { name: 'bbbbbbbbbbbb.mp4', size: 1 } },
    { id: 'cccccccccccc', status: 'downloading', created: Date.now() },
  ]));
  try {
    await writeFile(join(dir, 'account.json'), 'keep');
    const jobs = await new Jobs(dir, new CookieStore(dir)).load();
    assert.equal(jobs.get('aaaaaaaaaaaa').status, 'failed');
    assert.equal(jobs.get('bbbbbbbbbbbb').status, 'failed');
    assert.equal(jobs.get('cccccccccccc').status, 'failed');
    await jobs.remove('aaaaaaaaaaaa');
    assert.ok((await readdir(dir)).includes('account.json'));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('第 11 条：Cookie 改动按顺序落盘，过期的检查结果不记', async () => {
  const dir = await jobsDir();
  try {
    const store = await new CookieStore(dir).load();
    const v1 = await store.set('bilibili', [{ name: 'SESSDATA', value: '1' }]);
    const v2 = await store.set('bilibili', [{ name: 'SESSDATA', value: '2' }]);
    await store.setCheck('bilibili', v1, { ok: true, text: '旧的' });
    assert.equal(store.view.bilibili.check, null);
    await store.setCheck('bilibili', v2, { ok: true, text: '新的' });
    assert.equal(store.view.bilibili.check.text, '新的');
    const again = await new CookieStore(dir).load();
    assert.equal(again.pairs('bilibili')[0].value, '2');
    assert.equal(again.forBrowser('bilibili')[0].httpOnly, true);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('复审第 8 条：没登记的旧文件只删本站自己命名的；坏索引另存不覆盖', async () => {
  const dir = await jobsDir('[]');
  try {
    const old = new Date(Date.now() - 8 * 24 * 3600_000);
    for (const name of ['aaaaaaaaaaaa.mp4', '我自己放的.mp4']) {
      await writeFile(join(dir, 'files', name), 'x');
      await utimes(join(dir, 'files', name), old, old);
    }
    await new Jobs(dir, new CookieStore(dir)).load();
    assert.deepEqual(await readdir(join(dir, 'files')), ['我自己放的.mp4']);
  } finally { await rm(dir, { recursive: true, force: true }); }
  const broken = await jobsDir('{坏了');
  try {
    await new Jobs(broken, new CookieStore(broken)).load();
    assert.ok((await readdir(broken)).some(n => n.startsWith('jobs.json.broken-')));
  } finally { await rm(broken, { recursive: true, force: true }); }
});

test('复审第 4、6 条：关服务后不接新任务、不能重试', async () => {
  const dir = await jobsDir(JSON.stringify([{ id: 'aaaaaaaaaaaa', status: 'failed', created: Date.now() }]));
  try {
    const jobs = await new Jobs(dir, new CookieStore(dir)).load();
    await jobs.stop();
    assert.match(jobs.add('https://www.douyin.com/video/7712737964660477224').error, /重启/);
    assert.equal(jobs.retry('aaaaaaaaaaaa'), false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
