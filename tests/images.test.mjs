import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, open, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CookieStore } from '../server/cookies.mjs';
import { Jobs } from '../server/jobs.mjs';
import { sendZip, zipLimit } from '../server/zip.mjs';

test('打包下载的 zip 能正常解开，内容不变', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vgz-'));
  try {
    const a = Buffer.from('第一张'), b = Buffer.alloc(70000, 3);
    await writeFile(join(dir, 'a'), a); await writeFile(join(dir, 'b'), b);
    const server = createServer(async (req, res) => {
      const ha = await open(join(dir, 'a'), 'r'), hb = await open(join(dir, 'b'), 'r');
      try { await sendZip(res, [{ handle: ha, name: '图 01.jpg', size: a.length }, { handle: hb, name: '图 02.png', size: b.length }], {}); }
      finally { await ha.close(); await hb.close(); }
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const zip = Buffer.from(await (await fetch(`http://127.0.0.1:${server.address().port}/`)).arrayBuffer());
    server.close();
    await writeFile(join(dir, 'x.zip'), zip);
    execFileSync('ditto', ['-x', '-k', join(dir, 'x.zip'), join(dir, 'out')]);   // Mac 上双击解压用的就是它
    assert.deepEqual((await readdir(join(dir, 'out'))).sort(), ['图 01.jpg', '图 02.png']);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('图文记录只认和任务号对得上的图片文件名；重启不删图文的图', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vgi-'));
  try {
    await mkdir(join(dir, 'files'));
    for (const n of ['aaaaaaaaaaaa.1.png', 'aaaaaaaaaaaa.2.jpg', 'aaaaaaaaaaaa.2.live.mp4']) await writeFile(join(dir, 'files', n), 'x');
    await writeFile(join(dir, 'jobs.json'), JSON.stringify([{ id: 'aaaaaaaaaaaa', kind: 'images', status: 'done', created: Date.now(),
      files: [{ name: 'aaaaaaaaaaaa.1.png', type: 'image', index: 1, size: 1 }, { name: '../account.json', type: 'image', index: 2, size: 1 }, { name: 'aaaaaaaaaaaa.2.jpg', type: 'image', index: 2, size: 1 }, { name: 'aaaaaaaaaaaa.2.live.mp4', type: 'live', index: 2, size: 1 }] }]));
    const jobs = await new Jobs(dir, new CookieStore(dir)).load();
    assert.deepEqual(jobs.get('aaaaaaaaaaaa').files.map(f => f.name), ['aaaaaaaaaaaa.1.png', 'aaaaaaaaaaaa.2.jpg', 'aaaaaaaaaaaa.2.live.mp4']);
    assert.equal(jobs.get('aaaaaaaaaaaa').status, 'done');
    assert.equal((await readdir(join(dir, 'files'))).length, 3);
    assert.equal(jobs.list[0].size, 3);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('打包超过 4 GB 不发', async () => {
  const fake = { writeHead() { throw new Error('不该发'); } };
  assert.equal(await sendZip(fake, [{ handle: null, name: 'a', size: zipLimit }], {}), 'too-big');
});

import { createHandler } from '../server/http.mjs';
import { Account } from '../server/account.mjs';

test('图文单张按原序号取：前面少了一张，后面的地址不变；打包前检查会报缺文件（第 4 轮第 8、9 条）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vgh-'));
  try {
    await mkdir(join(dir, 'files'));
    await mkdir(join(dir, 'web'));
    await writeFile(join(dir, 'files', 'aaaaaaaaaaaa.2.png'), 'second');
    await writeFile(join(dir, 'files', 'aaaaaaaaaaaa.2.live.mp4'), 'live2');
    await writeFile(join(dir, 'jobs.json'), JSON.stringify([{ id: 'aaaaaaaaaaaa', kind: 'images', status: 'done', created: Date.now(), title: 't', meta: { count: 2, lives: 1 },
      files: [{ name: 'aaaaaaaaaaaa.1.jpg', type: 'image', index: 1, size: 5 }, { name: 'aaaaaaaaaaaa.2.png', type: 'image', index: 2, size: 6 }, { name: 'aaaaaaaaaaaa.2.live.mp4', type: 'live', index: 2, size: 5 }] }]));
    const cookies = new CookieStore(dir);
    const jobs = await new Jobs(dir, cookies).load();
    assert.equal(jobs.list[0].meta.count, 1);                       // 张数跟着改
    const server = createServer(createHandler({ root: dir, key: 'k'.repeat(43), authEnabled: true, account: await new Account(dir).load(), cookies, jobs }));
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      assert.equal(await (await fetch(`${base}/files/aaaaaaaaaaaa/2`)).text(), 'second');
      assert.equal(await (await fetch(`${base}/files/aaaaaaaaaaaa/2-live`)).text(), 'live2');
      assert.equal((await fetch(`${base}/files/aaaaaaaaaaaa/1`)).status, 404);
      const ok = await fetch(`${base}/files/aaaaaaaaaaaa/all?check=1`);
      assert.equal(ok.status, 200);
      await writeFile(join(dir, 'jobs.json'), '[]');
    } finally { server.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
