// 12-06：搬到硬盘时同名文件互相覆盖（标题、作者一样的两条），丢了约 269 条
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { claim } from '../server/storage.mjs';

test('搬到硬盘：同名的不覆盖，加 (2)、(3)；同时占名也不会撞上', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vgs-'));
  try {
    const names = await Promise.all(Array.from({ length: 5 }, () => claim(dir, '标题 - 作者.mp4')));
    assert.equal(new Set(names).size, 5);
    assert.deepEqual((await readdir(dir)).sort(), ['标题 - 作者 (2).mp4', '标题 - 作者 (3).mp4', '标题 - 作者 (4).mp4', '标题 - 作者 (5).mp4', '标题 - 作者.mp4']);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
