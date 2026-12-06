// 12-05：抖音标题被 .slice 切出半个 emoji，iPhone App 读 /api/state 整份报「格式不正确」，一条都存不进相册。
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { cut } from '../server/platforms.mjs';

test('cut 不把 emoji 切成半个', () => {
  const s = 'ab😀cd';
  assert.equal(cut(s, 3), 'ab😀');
  assert.equal(cut('x\ud83d', 5), 'x�');  // 本来就残缺的也换掉
  assert.ok(cut('😀'.repeat(100), 59).isWellFormed());
});

test('网站代码里截标题、文案、名字不许用 .slice（会切出半个 emoji），要用 platforms.mjs 的 cut', async () => {
  const dir = new URL('../server/', import.meta.url).pathname;
  const bad = [];
  for (const name of await readdir(dir)) {
    if (!name.endsWith('.mjs')) continue;
    const lines = (await readFile(join(dir, name), 'utf8')).split('\n');
    lines.forEach((line, i) => {
      if (/(title|desc|name|nickname|text_raw)[^\n]{0,40}\.slice\(0,\s*\d+\)/i.test(line) && !/text\.slice\(0, 200\)/.test(line)) bad.push(`${name}:${i + 1}`);
    });
  }
  assert.deepEqual(bad, [], '改成 cut(文字, 长度)，从 ./platforms.mjs 导入');
});
