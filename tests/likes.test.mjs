import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LikesCleaner } from '../server/likes.mjs';
import { UserError } from '../server/platforms.mjs';

const note = (n, type = 'video') => ({ id: String(n).padStart(24, 'a'), token: 't', type, title: `第${n}条`, author: '作者' });

// 假的下载队列：fail 里的作品下载失败，其他的「下好」并真的写一个文件
function fakeJobs(dir, fail = new Set()) {
  const jobs = new Map();
  return {
    async addAndSave(url, { key }) {
      const id = key.split(':')[1];
      if (jobs.has(key)) return { duplicate: true };
      const name = `${id}.mp4`;
      await writeFile(join(dir, name), 'video-' + id);
      jobs.set(key, { id, key, status: fail.has(id) ? 'failed' : 'done', error: fail.has(id) ? '下不了' : null, title: id, author: 'a', file: { name }, kind: 'video' });
      return { job: {} };
    },
    findByKey: key => jobs.get(key) ?? null,
    get: id => [...jobs.values()].find(j => j.id === id),
    filesOf: (job, { anyway = false } = {}) => job?.status === 'done' && (!job.phoneSaved || anyway) ? [{ path: join(dir, job.file.name), name: `${job.id}.mp4` }] : [],
  };
}

async function run(cleaner) {
  // 上一轮刚停下、还在收尾时 start() 会返回 false（正确行为）：等它收完再开始
  for (let i = 0; i < 400 && !cleaner.start(); i++) await new Promise(r => setTimeout(r, 10));
  for (let i = 0; i < 400 && !['done', 'stopped'].includes(cleaner.view.status); i++) await new Promise(r => setTimeout(r, 10));
  return cleaner.view;
}

test('点赞清理：下好并另存到 Mac 才取消；没下成的保留点赞', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vgl-'));
  try {
    await mkdir(join(dir, 'files')); await mkdir(join(dir, 'save'));
    const notes = [note(1), note(2, 'images'), note(3)];
    const unliked = [];
    const cleaner = await new LikesCleaner(dir, { pairs: () => [1] }, fakeJobs(join(dir, 'files'), new Set([notes[1].id])), {
      saveRoot: join(dir, 'save'), pace: false,
      listFn: async () => ({ me: { id: 'me', name: '测试号' }, notes }),
      unlikeFn: async (c, item) => { unliked.push(item.id); return 'unliked'; },
    }).load();
    const v = await run(cleaner);
    assert.equal(v.status, 'done');
    assert.deepEqual(unliked, [notes[0].id, notes[2].id]);            // 第 2 条没下成，不取消
    assert.equal(v.unliked, 2); assert.equal(v.failed, 1);
    // 本人 12-05：取消点赞后删掉 Mac 上另存的（网站下载记录里还有一份，App 会存进手机）
    assert.deepEqual(await readdir(join(dir, 'save', '小红书点赞-测试号')), []);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('点赞清理：小红书拒了取消点赞就整个停下，后面的不再动；再开始接着来', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vgl-'));
  try {
    await mkdir(join(dir, 'files'));
    const notes = [note(1), note(2), note(3)];
    const unliked = [];
    let refuse = true;
    const cleaner = await new LikesCleaner(dir, { pairs: () => [1] }, fakeJobs(join(dir, 'files')), {
      saveRoot: join(dir, 'save'), pace: false,
      listFn: async () => ({ me: { id: 'me', name: '测试号' }, notes }),
      unlikeFn: async (c, item) => { if (refuse && item.id === notes[1].id) throw new UserError('小红书拒了取消点赞（300013 访问频次异常）'); unliked.push(item.id); return 'unliked'; },
    }).load();
    let v = await run(cleaner);
    assert.equal(v.status, 'stopped');
    assert.match(v.message, /先停下了/);
    assert.deepEqual(unliked, [notes[0].id]);
    refuse = false;
    v = await run(cleaner);                                            // 再点开始：接着来
    assert.equal(v.status, 'done');
    assert.deepEqual(unliked, [notes[0].id, notes[1].id, notes[2].id]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('点赞清理：取消点赞时网站上那份已经没了、也没存进手机，另存不删', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vgl-'));
  try {
    await mkdir(join(dir, 'files'));
    const notes = [note(7)];
    const jobs = fakeJobs(join(dir, 'files'));
    const cleaner = await new LikesCleaner(dir, { pairs: () => [1] }, jobs, {
      saveRoot: join(dir, 'save'), pace: false,
      listFn: async () => ({ me: { id: 'me', name: '测试号' }, notes }),
      // 取消点赞的时候，网站上的文件刚好没了
      unlikeFn: async () => { jobs.filesOf = () => []; return 'unliked'; },
    }).load();
    const v = await run(cleaner);
    assert.equal(v.unliked, 1);
    assert.deepEqual(await readdir(join(dir, 'save', '小红书点赞-测试号')), [`${notes[0].id}.mp4`]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('点赞清理：已经存进手机（Mac 上文件已删）的，取消点赞后另存也删（12-05 剩下 46 个没删）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vgl-'));
  try {
    await mkdir(join(dir, 'files'));
    const notes = [note(8)];
    const jobs = fakeJobs(join(dir, 'files'));
    const cleaner = await new LikesCleaner(dir, { pairs: () => [1] }, jobs, {
      saveRoot: join(dir, 'save'), pace: false,
      listFn: async () => ({ me: { id: 'me', name: '测试号' }, notes }),
      // 取消点赞前，App 已经把它存进手机、网站删了 Mac 上的文件
      unlikeFn: async (c, item) => { jobs.findByKey(`xhs:${item.id}`).phoneSaved = Date.now(); return 'unliked'; },
    }).load();
    await run(cleaner);
    assert.deepEqual(await readdir(join(dir, 'save', '小红书点赞-测试号')), []);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

import { UnlikeGate } from '../server/likes-manager.mjs';
test('两个账号：取消点赞轮流做，一个号全部取消完另一个号才开始（本人 12-05）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vgm-'));
  try {
    await mkdir(join(dir, 'files'));
    const gate = new UnlikeGate(() => '另一个账号');
    const log = [];
    const make = (name, file, ids) => new LikesCleaner(dir, { pairs: () => [1] }, fakeJobs(join(dir, 'files')), {
      saveRoot: join(dir, 'save-' + name), pace: false, file, autoResume: false, unlikeGate: gate,
      listFn: async () => ({ me: { id: name, name }, notes: ids.map(n => note(n)) }),
      unlikeFn: async () => { log.push(name + '开始'); await new Promise(r => setTimeout(r, 15)); log.push(name + '结束'); return 'unliked'; },
    });
    const a = await make('A', 'a.json', [1, 2, 3]).load();
    const b = await make('B', 'b.json', [4, 5]).load();
    await Promise.all([run(a), run(b)]);
    assert.equal(a.view.unliked, 3);
    assert.equal(b.view.unliked, 2);
    // 不交错：一个账号的取消全部做完，另一个才开始
    const order = log.filter(x => x.endsWith('开始')).map(x => x[0]).join('');
    assert.ok(order === 'AAABB' || order === 'BBAAA', order);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
