import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Account } from '../server/account.mjs';
import { CookieStore, parseCookie } from '../server/cookies.mjs';
import { parseState } from '../server/extract.mjs';
import { createHandler } from '../server/http.mjs';
import { Jobs, downloadName } from '../server/jobs.mjs';
import { findLink, identify, mediaAllowed, platformOf, resolve } from '../server/platforms.mjs';

test('从分享文字里认出链接', () => {
  assert.equal(findLink('7.83 复制打开抖音，看看【xx】 https://v.douyin.com/AbCd12/ a@b.cn 09/05'), 'https://v.douyin.com/AbCd12/');
  assert.equal(findLink('南宫小可爱 http://xhslink.com/o/bCCiZBBYxR 复制本条信息'), 'http://xhslink.com/o/bCCiZBBYxR');
  // 本人 12-05 从手机复制的分享文字（短链接是 xhslink.cn）
  assert.equal(findLink('看完这个感觉通透不少了 https://xhslink.cn/o/32kppvh2WKh 复制后直接打开【小红书】，笔记即刻可见。'), 'https://xhslink.cn/o/32kppvh2WKh');
  assert.equal(findLink('xhslink.cn/o/32kppvh2WKh'), 'https://xhslink.cn/o/32kppvh2WKh');
  assert.equal(findLink('【标题】 https://b23.tv/x1y2z3。'), 'https://b23.tv/x1y2z3');
  assert.equal(findLink('BV1urWX6bEnM'), 'https://www.bilibili.com/video/BV1urWX6bEnM/');
  assert.equal(findLink('v.douyin.com/AbCd12/'), 'https://v.douyin.com/AbCd12/');
  assert.equal(findLink('https://example.com/video/1'), null);
  assert.equal(findLink('https://douyin.com.evil.com/video/123456789'), null);
  assert.equal(findLink('随便一句话'), null);
});

test('认平台和视频编号', () => {
  assert.deepEqual(identify('https://www.douyin.com/video/7712737964660477224'), { platform: 'douyin', id: '7712737964660477224', short: false });
  assert.equal(identify('https://www.douyin.com/jingxuan?modal_id=7712737964660477224').id, '7712737964660477224');
  assert.equal(identify('https://v.douyin.com/AbCd12/').short, true);
  assert.deepEqual(identify('https://www.bilibili.com/video/BV1urWX6bEnM/?p=3'), { platform: 'bilibili', id: 'BV1urWX6bEnM', p: 3, short: false });
  assert.throws(() => identify('https://www.bilibili.com/bangumi/play/ep1'), /番剧/);
  assert.equal(identify('https://www.xiaohongshu.com/explore/6af42954000000001b01cacf?xsec_token=1').id, '6af42954000000001b01cacf');
  assert.equal(platformOf('https://evilxiaohongshu.com/x'), null);
});

test('只从平台自己的视频服务器下', () => {
  assert.ok(mediaAllowed('https://sns-video-bd.xhscdn.com/pre_post/abc'));
  assert.ok(mediaAllowed('https://upos-sz-mirrorcosov.bilivideo.com/x.m4s?a=1'));
  assert.ok(mediaAllowed('https://v3-dy-o.zjcdn.com/abc/video/tos/x'));
  assert.ok(!mediaAllowed('https://127.0.0.1/x'));
  assert.ok(!mediaAllowed('http://169.254.169.254/latest'));
  assert.ok(!mediaAllowed('https://xhscdn.com.evil.net/x'));
  assert.ok(!mediaAllowed('file:///etc/passwd'));
  assert.ok(!mediaAllowed('https://user:pw@sns-video-bd.xhscdn.com/x'));
});

test('跟短链接跳转：跳出平台就停', async () => {
  const hops = { 'https://v.douyin.com/a/': 'https://www.iesdouyin.com/share/video/123456789/', 'https://b23.tv/x': 'http://127.0.0.1:8290/api/state' };
  const fakeFetch = async url => hops[url]
    ? { status: 302, headers: new Headers({ location: hops[url] }), body: null }
    : { status: 200, headers: new Headers(), ok: true, body: null };
  const ok = await resolve('https://v.douyin.com/a/', { fetchImpl: fakeFetch });
  assert.equal(ok.url, 'https://www.iesdouyin.com/share/video/123456789/');
  await assert.rejects(resolve('https://b23.tv/x', { fetchImpl: fakeFetch }), /别的网站/);
});

test('认 Cookie', () => {
  assert.deepEqual(parseCookie('cookie: SESSDATA=abc%2C1; bili_jct=x; buvid3=1-2'), [
    { name: 'SESSDATA', value: 'abc%2C1' }, { name: 'bili_jct', value: 'x' }, { name: 'buvid3', value: '1-2' }]);
  assert.equal(parseCookie(''), null);
  assert.equal(parseCookie('随便写的'), null);
  assert.equal(parseCookie('a=b\u0000c'), null);
  assert.equal(parseCookie('a'.repeat(20000) + '=1'), null);
});

test('读小红书页面里的数据（带 undefined）', () => {
  const html = '<script>window.__INITIAL_STATE__={"a":undefined,"b":[1,undefined],"c":"x"}</script>';
  assert.deepEqual(parseState(html, 'window.__INITIAL_STATE__'), { a: null, b: [1, null], c: 'x' });
  assert.equal(parseState('<html></html>', 'window.__INITIAL_STATE__'), null);
});

test('下载文件名去掉不能用的字符', () => {
  assert.equal(downloadName({ id: 'x', title: 'a/b:c*?', author: '某人' }), 'a b c - 某人.mp4');
  assert.equal(downloadName({ id: 'abc', title: '', author: '' }), 'abc.mp4');
});

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'vg-'));
  await mkdir(join(root, 'web'));
  await writeFile(join(root, 'web', 'index.html'), '<h1>ok</h1>');
  const dataDir = join(root, 'data');
  const account = await new Account(dataDir).load();
  const cookies = await new CookieStore(dataDir).load();
  const jobs = await new Jobs(dataDir, cookies).load();
  // 造一条下好的任务
  const bytes = Buffer.alloc(5000, 7);
  await writeFile(join(jobs.filesDir, 'aaaaaaaaaaaa.mp4'), bytes);
  await writeFile(join(dataDir, 'secret.txt'), 'nope');
  const job = { id: 'aaaaaaaaaaaa', status: 'done', created: Date.now(), finished: Date.now(), title: '测试', author: '我', file: { name: 'aaaaaaaaaaaa.mp4', size: bytes.length }, notes: [] };
  jobs.get = id => id === job.id ? job : null;
  const key = 'k'.repeat(43);
  const server = createServer(createHandler({ root, key, authEnabled: true, account, cookies, jobs }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  return { root, server, base, key, bytes, close: async () => { server.close(); await rm(root, { recursive: true, force: true }); } };
}

// 用别的 Host 冒充从外网（NAS 反向代理）来的请求（fetch 会丢掉 Host 头，只能用 http 模块）
function hit(base, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((done, fail) => {
    const req = httpRequest(base + path, { method, headers: { Host: 'video.example.com', ...headers } }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => done({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString() }));
    });
    req.on('error', fail);
    req.end(body);
  });
}

test('外网来的请求要登录；本机免登录', async () => {
  const s = await setup();
  try {
    assert.equal((await hit(s.base, '/api/state')).status, 401);
    assert.equal((await hit(s.base, '/files/aaaaaaaaaaaa')).status, 401);
    assert.equal((await hit(s.base, '/covers/aaaaaaaaaaaa')).status, 401);
    assert.equal((await fetch(`${s.base}/api/state`)).status, 200);
    // 首页不用登录（登录界面在里面）
    assert.equal((await hit(s.base, '/')).status, 200);
    // 口令登录拿到 Cookie 后能看
    const login = await hit(s.base, '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: s.key }) });
    assert.equal(login.status, 200);
    const cookie = login.headers['set-cookie'][0].split(';')[0];
    assert.ok(!cookie.includes(s.key), '登录 Cookie 里不能是口令本身');
    assert.equal((await hit(s.base, '/api/state', { headers: { Cookie: cookie } })).status, 200);
    assert.equal((await hit(s.base, '/files/aaaaaaaaaaaa', { headers: { Cookie: cookie } })).status, 200);
    assert.equal((await hit(s.base, '/api/login', { method: 'POST', body: JSON.stringify({ key: 'wrong' }) })).status, 401);
    // 带口令的链接：发 Cookie 并去掉口令
    const link = await hit(s.base, `/?k=${s.key}`);
    assert.equal(link.status, 302);
    assert.equal(link.headers.location, '/');
  } finally { await s.close(); }
});

test('改东西要带本站请求头（挡跨站）', async () => {
  const s = await setup();
  try {
    const post = headers => fetch(`${s.base}/api/jobs`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ text: 'https://example.com' }) });
    assert.equal((await post({})).status, 403);
    assert.equal((await post({ 'X-Video-Grab': '1', Origin: 'https://evil.com' })).status, 403);
    assert.equal((await post({ 'X-Video-Grab': '1' })).status, 400);   // 过了检查，链接不认得
  } finally { await s.close(); }
});

test('视频文件支持分段读取，读不到别的文件', async () => {
  const s = await setup();
  try {
    const full = await fetch(`${s.base}/files/aaaaaaaaaaaa`);
    assert.equal(full.status, 200);
    assert.equal(full.headers.get('accept-ranges'), 'bytes');
    assert.equal((await full.arrayBuffer()).byteLength, s.bytes.length);
    const part = await fetch(`${s.base}/files/aaaaaaaaaaaa`, { headers: { Range: 'bytes=10-19' } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('content-range'), `bytes 10-19/${s.bytes.length}`);
    assert.equal((await part.arrayBuffer()).byteLength, 10);
    const tail = await fetch(`${s.base}/files/aaaaaaaaaaaa`, { headers: { Range: 'bytes=-100' } });
    assert.equal((await tail.arrayBuffer()).byteLength, 100);
    assert.equal((await fetch(`${s.base}/files/aaaaaaaaaaaa`, { headers: { Range: 'bytes=99999-' } })).status, 416);
    const dl = await fetch(`${s.base}/files/aaaaaaaaaaaa?dl=1`);
    assert.match(dl.headers.get('content-disposition'), /attachment; .*filename\*=UTF-8''%E6%B5%8B%E8%AF%95/);
    await dl.arrayBuffer();
    assert.equal((await fetch(`${s.base}/files/bbbbbbbbbbbb`)).status, 404);
    assert.equal((await fetch(`${s.base}/files/..%2Fsecret.txt`)).status, 400);
    assert.equal((await fetch(`${s.base}/..%2Fdata%2Fsecret.txt`)).status, 400);
    assert.equal((await fetch(`${s.base}/%2e%2e/data/secret.txt`)).status, 404);
  } finally { await s.close(); }
});

test('Cookie 存进去页面上只看到状态，看不到内容', async () => {
  const s = await setup();
  try {
    const h = { 'Content-Type': 'application/json', 'X-Video-Grab': '1' };
    assert.equal((await fetch(`${s.base}/api/cookies/douyin`, { method: 'PUT', headers: h, body: JSON.stringify({ value: '不是cookie' }) })).status, 400);
    const r = await fetch(`${s.base}/api/cookies/douyin`, { method: 'PUT', headers: h, body: JSON.stringify({ value: 'sessionid=SECRET123; ttwid=1' }) });
    assert.equal(r.status, 200);
    const text = await (await fetch(`${s.base}/api/state`)).text();
    assert.ok(!text.includes('SECRET123'));
    assert.equal(JSON.parse(text).cookies.douyin.set, true);
    const saved = await readFile(join(s.root, 'data', 'cookies.json'), 'utf8');
    assert.ok(saved.includes('SECRET123'));
    assert.equal((await fetch(`${s.base}/api/cookies/other`, { method: 'PUT', headers: h, body: '{}' })).status, 404);
  } finally { await s.close(); }
});

test('认微博链接', () => {
  assert.equal(findLink('分享一条微博 https://weibo.com/1234567890/RtZcBbrvt 来自微博'), 'https://weibo.com/1234567890/RtZcBbrvt');
  assert.equal(findLink('m.weibo.cn/status/5371467772727347'), 'https://m.weibo.cn/status/5371467772727347');
  assert.deepEqual(identify('https://weibo.com/1234567890/RtZcBbrvt?pagetype=profilefeed'), { platform: 'weibo', id: 'RtZcBbrvt', short: false });
  assert.equal(identify('https://m.weibo.cn/detail/5371467772727347').id, '5371467772727347');
  assert.equal(identify('https://weibo.com/detail/5371467772727347').id, '5371467772727347');
  assert.equal(identify('https://mapp.api.weibo.cn/fx/abc.html').short, true);
  assert.equal(identify('http://t.cn/AXHL5Ljw').short, true);
  assert.throws(() => identify('https://weibo.com/tv/show/1034:5371'), /视频页/);
  assert.ok(mediaAllowed('https://wx4.sinaimg.cn/large/71d5b1efgy1ijq5ijfmhfj22co3j07wj.jpg'));
  assert.ok(mediaAllowed('https://f.video.weibocdn.com/o0/x.mp4?label=mp4_720p'));
  assert.ok(!mediaAllowed('https://sinaimg.cn.evil.com/x.jpg'));
});

test('登录：用户名不分大小写、不管首尾空格，连着登录都行（本人 12-05：第二次登录说密码错）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vga-'));
  try {
    const a = await new Account(dir).load();
    assert.equal(await a.set({ username: 'alice', password: 'abcdefgh1' }), 'ok');
    for (const name of ['alice', 'Alice', ' ALICE ']) assert.equal(await a.login(name, 'abcdefgh1'), 'ok');
    assert.equal(await a.login('alice', 'abcdefgh2'), 'wrong');
    assert.equal(await a.login('alice', 'abcdefgh1'), 'ok');
  } finally { await rm(dir, { recursive: true, force: true }); }
});
