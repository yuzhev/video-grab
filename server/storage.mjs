// 把下好的文件搬出 Mac：先外接硬盘（留 20 GB 不用），满了再经 ssh 搬到 Windows 的几个盘（各留 50 GB）。
// 抖音喜欢和「整个主页下载」共用。
// 存哪写在 data/config.json（不进代码库）：{ "disk": "/Volumes/硬盘名", "winHost": "ssh 里的主机名", "winDrives": ["F", "G"] }
// 也可以用环境变量 VG_DISK、VG_WIN_HOST。两样都不写时，只能选「存手机」。
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { copyFile, mkdir, open, rename, stat, statfs, unlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { UserError, cut } from './platforms.mjs';

const exec = promisify(execFile);
const conf = (() => { try { return JSON.parse(readFileSync(new URL('../data/config.json', import.meta.url), 'utf8')); } catch { return {}; } })();
export const diskRoot = process.env.VG_DISK || conf.disk || null;
export const diskName = diskRoot ? basename(diskRoot) : '外接硬盘';
const diskKeep = 20 * 1024 ** 3;
const winHost = process.env.VG_WIN_HOST || conf.winHost || null;
const winDrives = conf.winDrives ?? ['F', 'G'];
const winKeep = 50 * 1024 ** 3;

// 先放着、过一会儿再试（不算失败）
export class Later extends UserError {}

// folder：硬盘上的相对目录（可以有一层子目录）；winBase：Windows 上放在哪个目录下；tag：这一条的编号（Windows 上加在文件名后，免得重名）
export async function moveOut(files, size, { folder, winBase, signal, tag = '' }) {
  const parts = String(folder).split('/').map(p => safeName(p, 'folder'));
  // 1. 外接硬盘
  const disk = diskRoot ? await statfs(diskRoot).then(i => i.bavail * i.bsize, () => 0) : 0;
  if (disk - size > diskKeep) {
    const dir = join(diskRoot, ...parts);
    await mkdir(dir, { recursive: true });
    for (const f of files) {
      if (signal?.aborted) throw signal.reason;
      // 重名的不覆盖（12-06：标题、作者一样的两条，后搬的把先搬的盖掉了，约 269 条）：先占住一个没人用的名字
      const target = await claim(dir, safeName(f.name));
      try {
        await copyFile(f.path, target + '.part');
        if ((await stat(target + '.part')).size !== (await stat(f.path)).size) throw new Error('复制到硬盘大小不对');
        await rename(target + '.part', target);
      } catch (error) {
        await unlink(target + '.part').catch(() => {});
        await unlink(target).catch(() => {});
        throw error;
      }
    }
    return { kind: 'disk', label: `硬盘「${diskName}」` };
  }
  // 2. Windows
  if (!winHost) throw new Later(diskRoot ? `硬盘「${diskName}」快满了（或没接上），又没设 Windows，先停下` : '没设外接硬盘：在 data/config.json 里写上 disk（见 README）');
  for (const drive of winDrives) {
    const free = await winFree(drive);
    if (free === null) throw new Later('连不上 Windows（关机了或者不在线），先放着，等它在线再搬');
    if (free - size <= winKeep) continue;
    const dir = `${drive}:/${winBase}/${parts.join('/')}`;
    await exec('ssh', ['-o', 'ConnectTimeout=10', winHost, `powershell -NoProfile -Command "New-Item -ItemType Directory -Force -Path '${dir.replace(/'/g, "''")}' | Out-Null"`], { timeout: 60_000 });
    for (const f of files) {
      if (signal?.aborted) throw signal.reason;
      await exec('scp', ['-q', '-o', 'ConnectTimeout=10', f.path, `${winHost}:${dir}/${withTag(safeName(f.name), tag)}`], { timeout: 60 * 60_000 });
    }
    return { kind: 'win', label: `Windows ${drive} 盘` };
  }
  throw new Later('硬盘和 Windows 都快满了，先停下');
}

// 在 dir 里占一个还没人用的文件名（同名就加 (2)、(3)…）：用「只在不存在时新建」占位，几条同时搬也不会撞上
export async function claim(dir, name) {
  const dot = name.lastIndexOf('.');
  const [base, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  for (let n = 1; n < 1000; n++) {
    const target = join(dir, n === 1 ? name : `${base} (${n})${ext}`);
    try { await (await open(target, 'wx')).close(); return target; }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  throw new Error('同名文件太多');
}

const withTag = (name, tag) => {
  if (!tag) return name;
  const dot = name.lastIndexOf('.');
  return dot > 0 ? `${name.slice(0, dot)} [${tag}]${name.slice(dot)}` : `${name} [${tag}]`;
};

async function winFree(drive) {
  try {
    const { stdout } = await exec('ssh', ['-o', 'ConnectTimeout=10', winHost, `powershell -NoProfile -Command "(Get-Volume -DriveLetter ${drive}).SizeRemaining"`], { timeout: 30_000 });
    const n = Number(stdout.trim());
    return Number.isFinite(n) ? n : null;
  } catch { return null; }
}

// exFAT 和 Windows 都不认的字符换掉；不许 . 和 .. 当目录名
export function safeName(name, kind = 'file') {
  const s = cut(String(name ?? '').replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim(), 150).replace(/^\.+$/, '');
  return s || (kind === 'folder' ? '未命名' : 'video.mp4');
}
