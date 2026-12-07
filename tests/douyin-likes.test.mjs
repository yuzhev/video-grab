import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Account } from '../server/account.mjs';
import { CookieStore } from '../server/cookies.mjs';
import { DouyinLikes } from '../server/douyin-likes.mjs';
import { douyinPlanFromItem } from '../server/extract.mjs';
import { createHandler } from '../server/http.mjs';
import { Jobs } from '../server/jobs.mjs';

const secUid = 'MS4wLjABAAAAtest';
const aweme = (n, extra = {}) => ({
  aweme_id: String(7000000000000000000n + BigInt(n)), desc: `第${n}条`, author: { nickname: '作者' },
  video: { bit_rate: [{ bit_rate: 900, play_addr: { url_list: [`https://v26-web.douyinvod.com/x/${n}.mp4`], width: 1080, height: 1920 } }], play_addr: { url_list: [] }, cover: { url_list: [] } },
  ...extra,
});

// 假的下载队列：记下每条是不是带着插件给的地址交来的，然后直接「下好」
function fakeJobs(dir) {
  const jobs = new Map();
  const calls = [];
  const finish = async (key, preset) => {
    const id = key.split(':')[1];
    calls.push({ id, preset: !!preset });
    await writeFile(join(dir, `${id}.mp4`), 'x'.repeat(1000));
    jobs.set(key, { id, key, status: 'done', kind: 'video', file: { name: `${id}.mp4`, size: 1000 } });
    return { job: { id } };
  };
  return {
    calls,
    addAndSave: (url, { key }) => finish(key, null),
    addPlanAndSave: (url, plan, { key }) => finish(key, plan),
    findByKey: key => jobs.get(key) ?? null,
    filesOf: job => [{ path: join(dir, job.file.name), name: `${job.id}.mp4` }],
    markArchived: async () => true,
    retry: () => false,
  };
}

const until = async (cond, ms = 4000) => { for (let i = 0; i < ms / 20 && !cond(); i++) await new Promise(r => setTimeout(r, 20)); };

test('抖音喜欢：插件交来的按顺序下、带着地址下；重复的、编号不对的跳过；别的号不收', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vgdy-'));
  const jobs = fakeJobs(dir);
  // 账号先写好、开关关着（打开会真的去抖音查最新 15 条）
  await writeFile(join(dir, 'douyin-likes.json'), JSON.stringify({ enabled: false, secUid, name: '测试号' }));
  const likes = await new DouyinLikes(dir, jobs).load();
  try {
    await assert.rejects(likes.importItems({ secUid: 'MS4wLjABAAAAother', items: [aweme(1)] }), /不是「测试号」/);
    const r = await likes.importItems({ secUid, items: [aweme(1), aweme(2), { aweme_id: '../x' }, aweme(3, { video: { bit_rate: [{ play_addr: { url_list: ['https://evil.example.com/a.mp4'] } }] } })], totalHint: 55301 });
    assert.equal(r.added, 3);
    assert.equal(r.broken, 1);
    const again = await likes.importItems({ secUid, items: [aweme(1)] });
    assert.equal(again.added, 0);
    assert.equal(again.known, 1);
    await until(() => likes.view.done === 3);
    const v = likes.view;
    assert.equal(v.done, 3);
    assert.equal(v.where.phone, 3);
    assert.equal(v.bytes.phone, 3000);
    assert.equal(v.ext.totalHint, 55301);
    assert.equal(v.ext.pages, 2);
    // 地址可用的直接用；地址不在抖音视频服务器上的（第 3 条）改成按链接正常解析
    const byId = Object.fromEntries(jobs.calls.map(c => [c.id, c.preset]));
    assert.equal(byId[aweme(1).aweme_id], true);
    assert.equal(byId[aweme(3).aweme_id], false);
    // 只是来问排了多少的不算一页
    await likes.importItems({ secUid, items: [] });
    assert.equal(likes.view.ext.pages, 2);
    // 读完一次后，插件从头重读交来的页（不带 end）不能把「读完了」冲掉，不然进度又按抖音说的总数卡住
    await likes.importItems({ secUid, items: [aweme(2)], end: true });
    assert.equal(likes.view.ext.end, true);
    await likes.importItems({ secUid, items: [aweme(1)] });
    assert.equal(likes.view.ext.end, true, '重读时「读完了」被冲掉了：ext.end 要读完一次就一直留着');
  } finally {
    await likes.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test('抖音喜欢：插件给的那条直接算出原画质下载地址', () => {
  const plan = douyinPlanFromItem(aweme(5));
  assert.equal(plan.platform, 'douyin');
  assert.equal(plan.kind, 'video');
  assert.equal(plan.parts[0].sources[0].url, 'https://v26-web.douyinvod.com/x/5.mp4');
  assert.throws(() => douyinPlanFromItem({ aweme_id: 'abc' }), /编号/);
});

function hit(base, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((done, fail) => {
    const req = httpRequest(base + path, { method, headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => done({ status: res.statusCode, text: Buffer.concat(chunks).toString() }));
    });
    req.on('error', fail);
    req.end(body);
  });
}

test('抖音喜欢导入接口：只收本机 Chrome 插件', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vgdyh-'));
  const dataDir = join(root, 'data');
  await mkdir(join(root, 'web'), { recursive: true });
  await mkdir(dataDir);
  const account = await new Account(dataDir).load();
  const cookies = await new CookieStore(dataDir).load();
  const jobs = await new Jobs(dataDir, cookies).load();
  const seen = [];
  const douyinLikes = { importItems: async body => { seen.push(body); return { added: body.items.length, waiting: 0 }; } };
  const server = createServer(createHandler({ root, key: 'k'.repeat(43), authEnabled: true, account, cookies, jobs, douyinLikes }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const ext = 'chrome-extension://' + 'a'.repeat(32);
  const body = JSON.stringify({ items: [aweme(1)] });
  try {
    const ok = await hit(base, '/api/douyin-likes/import', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Video-Grab-Ext': '1', Origin: ext }, body });
    assert.equal(ok.status, 200, ok.text);
    // 网页冒充：没有插件请求头、来源不是插件、从外网来的
    assert.equal((await hit(base, '/api/douyin-likes/import', { method: 'POST', headers: { Origin: ext }, body })).status, 403);
    assert.equal((await hit(base, '/api/douyin-likes/import', { method: 'POST', headers: { 'X-Video-Grab-Ext': '1', Origin: 'https://evil.example.com' }, body })).status, 403);
    assert.equal((await hit(base, '/api/douyin-likes/import', { method: 'POST', headers: { 'X-Video-Grab-Ext': '1', Origin: ext, Host: 'video.example.com' }, body })).status, 403);
    assert.equal(seen.length, 1);
  } finally {
    server.close();
    await jobs.shutdown?.().catch?.(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('抖音喜欢：超过 5 分钟的视频不下，图文照下', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vgdy5-'));
  const jobs = fakeJobs(dir);
  await writeFile(join(dir, 'douyin-likes.json'), JSON.stringify({ enabled: false, secUid, name: '测试号' }));
  const likes = await new DouyinLikes(dir, jobs).load();
  try {
    const long = aweme(11); long.video.duration = 301_000;
    const ok = aweme(12); ok.video.duration = 299_000;
    const pics = aweme(13, { images: [{ url_list: ['https://p3-pc-sign.douyinpic.com/a.jpeg'] }], duration: 900_000 });
    const r = await likes.importItems({ secUid, items: [long, ok, pics] });
    assert.equal(r.added, 3);
    await until(() => likes.view.done === 2);
    assert.equal(likes.view.skipped, 1);
    assert.equal(likes.view.done, 2);
    assert.ok(!jobs.calls.some(c => c.id === long.aweme_id), '超过 5 分钟的不该交给下载队列');
  } finally {
    await likes.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test('网站回的数据里没有残缺字符（半个 emoji）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vgsur-'));
  const dataDir = join(root, 'data');
  await mkdir(join(root, 'web'), { recursive: true });
  await mkdir(dataDir);
  const account = await new Account(dataDir).load();
  const cookies = await new CookieStore(dataDir).load();
  const jobs = await new Jobs(dataDir, cookies).load();
  Object.defineProperty(jobs, 'list', { get: () => [{ id: 'aaaaaaaaaaaa', status: 'done', title: '好看\ud83d', author: '\ude00人' }] });
  const server = createServer(createHandler({ root, key: 'k'.repeat(43), authEnabled: true, account, cookies, jobs }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const text = await (await fetch(`http://127.0.0.1:${server.address().port}/api/state`)).text();
    assert.doesNotMatch(text, /\\ud[89a-f][0-9a-f]{2}/i);
  } finally { server.close(); await rm(root, { recursive: true, force: true }); }
});
