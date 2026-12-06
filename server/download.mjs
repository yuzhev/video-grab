import { execFile } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { rename, stat, statfs, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { UserError, desktopUA, mediaAllowed } from './platforms.mjs';

const exec = promisify(execFile);
export const ffmpeg = process.env.FFMPEG || '/opt/homebrew/bin/ffmpeg';
export const ffprobe = '/opt/homebrew/bin/ffprobe';
const stallMs = 45_000;
const maxFileBytes = 40 * 1024 ** 3;     // 单个文件最多 40 GB
const keepFreeBytes = 5 * 1024 ** 3;     // 磁盘至少留 5 GB 给别的程序（审查第 1 轮第 5 条）

async function freeBytes(dir) {
  const info = await statfs(dir);
  return info.bavail * info.bsize;
}
// 要写 need 字节前先看磁盘够不够
export async function ensureSpace(dir, need) {
  if ((await freeBytes(dir)) - need < keepFreeBytes) throw new UserError('Mac 的磁盘快满了，先清理一些空间再下');
}

// 按顺序试每个地址，第一个能下完的为准。onProgress(done, total)
export async function fetchToFile(sources, dest, { referer, signal, onProgress = () => {}, log = () => {}, minBytes = 1024, maxBytes = maxFileBytes }) {
  let lastError;
  const usable = sources.filter(s => mediaAllowed(s.url));
  for (const [i, source] of usable.entries()) {
    if (signal?.aborted) throw signal.reason ?? new Error('已取消');
    try {
      // 不是最后一个地址时，太慢就换下一个（同一个文件常有好几台服务器）
      await one(source.url, dest, { referer, signal, onProgress, slowCheck: i < usable.length - 1, minBytes, maxBytes });
      return source;
    } catch (error) {
      if (signal?.aborted || error instanceof UserError) { await unlink(dest).catch(() => {}); throw error; }
      lastError = error;
      log(`下载失败，换下一个地址：${new URL(source.url).hostname} ${error.message}`);
      await unlink(dest).catch(() => {});
    }
  }
  throw lastError ?? new Error('没有能用的下载地址');
}

const slowWindowMs = 15_000, slowBytes = 256 * 1024 * 15;

async function one(url, dest, { referer, signal, onProgress, slowCheck = false, minBytes = 1024, maxBytes = maxFileBytes }) {
  const stall = new AbortController();
  let timer = setTimeout(() => stall.abort(new Error('下载卡住了')), stallMs);
  const both = signal ? AbortSignal.any([signal, stall.signal]) : stall.signal;
  try {
    // 照浏览器播放时的样子带 Range 和 Origin：B 站的视频服务器不带 Range 直接回 567
    // 跳转自己跟：每一步先查是不是平台的视频服务器，再发请求
    let response, current = url;
    for (let hop = 0; ; hop++) {
      if (hop > 5) throw new Error('跳转太多');
      if (!mediaAllowed(current)) { response?.body?.cancel().catch(() => {}); throw new Error('跳到了别的网站'); }
      response = await fetch(current, {
        headers: { 'User-Agent': desktopUA, Referer: referer, Origin: new URL(referer).origin, Accept: '*/*', Range: 'bytes=0-' },
        signal: both, redirect: 'manual',
      });
      const location = response.headers.get('location');
      if (response.status < 300 || response.status >= 400 || !location) break;
      response.body?.cancel().catch(() => {});
      current = new URL(location, current).toString();
    }
    const reject = message => { response.body?.cancel().catch(() => {}); return new Error(message); };
    if (response.status !== 200 && response.status !== 206) throw reject(`HTTP ${response.status}`);
    const type = response.headers.get('content-type') ?? '';
    if (/text\/html|application\/json/.test(type)) throw reject(`拿到的不是视频（${type}）`);
    const length = Number(response.headers.get('content-length')) || 0;
    // 回 206 时要正好是从头到尾一整段，不然就是只给了一部分（审查第 1 轮第 10 条）
    if (response.status === 206) {
      const range = (response.headers.get('content-range') ?? '').match(/^bytes 0-(\d+)\/(\d+)$/);
      if (!range || Number(range[1]) + 1 !== Number(range[2]) || (length && length !== Number(range[2]))) throw reject('服务器只给了一部分');
    }
    // 206 以 Content-Range 里的总长为准，没给 Content-Length 也能核对是否下全（复审第 5 条）
    const total = response.status === 206 ? Number(response.headers.get('content-range').split('/')[1]) : length;
    if (total > maxBytes) throw reject('文件太大');
    try { await ensureSpace(dirname(dest), total || 2 * 1024 ** 3); } catch (error) { response.body?.cancel().catch(() => {}); throw error; }
    let done = 0, lastReport = 0, windowStart = Date.now(), windowBytes = 0, sinceDiskCheck = 0;
    const dir = dirname(dest);
    const body = Readable.fromWeb(response.body);
    body.on('data', chunk => {
      done += chunk.length;
      clearTimeout(timer);
      timer = setTimeout(() => stall.abort(new Error('下载卡住了')), stallMs);
      const now = Date.now();
      windowBytes += chunk.length;
      // 边写边看磁盘：两条一起下、不知道多大的也不会写满（复审第 3 条）
      sinceDiskCheck += chunk.length;
      if (sinceDiskCheck >= 64 * 1024 * 1024) {
        sinceDiskCheck = 0;
        freeBytes(dir).then(free => { if (free < keepFreeBytes) stall.abort(new UserError('Mac 的磁盘快满了，先清理一些空间再下')); }, () => {});
      }
      if (now - windowStart >= slowWindowMs) {
        if (slowCheck && windowBytes < slowBytes && (!total || total - done > slowBytes)) stall.abort(new Error('太慢了'));
        windowStart = now; windowBytes = 0;
      }
      if (done > maxBytes || (total && done > total)) stall.abort(new Error('文件太大或比说好的大'));
      if (now - lastReport > 300) { lastReport = now; onProgress(done, total); }
    });
    try {
      await pipeline(body, createWriteStream(dest, { mode: 0o600 }), { signal: both });
    } catch (error) {
      // 中途因为磁盘快满、太慢等被叫停：把真正的原因交给上层（磁盘快满要整组停下，审查第 4 轮第 5 条）
      if (stall.signal.aborted && stall.signal.reason instanceof Error) throw stall.signal.reason;
      throw error;
    }
    onProgress(done, total);
    const size = (await stat(dest)).size;
    if (total && size !== total) throw new Error(`没下完整（${size}/${total}）`);
    if (size < minBytes) throw new Error('文件太小，不像正常文件');
  } finally {
    clearTimeout(timer);
  }
}

// B 站画面和声音分开：原样拼进一个 mp4，不重新编码
// 先写到同目录的临时文件，成功了再换名；ffmpeg 不联网（只认本地文件）
export async function merge(video, audio, out, { hevc, signal }) {
  const v = await stat(video), a = await stat(audio);
  await ensureSpace(dirname(out), v.size + a.size);
  const temporary = out + '.merging.mp4';
  const args = ['-v', 'error', '-nostdin', '-protocol_whitelist', 'file', '-y', '-i', video, '-i', audio, '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy', '-movflags', '+faststart'];
  if (hevc) args.push('-tag:v', 'hvc1');   // 苹果设备认 hvc1 这个标签才放得了 HEVC
  args.push(temporary);
  try {
    await exec(ffmpeg, args, { timeout: 30 * 60_000, signal });
    await rename(temporary, out);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

// 图片尺寸用 macOS 自带的 sips 读：ffprobe 读 HEIC 只读到第一块 512×512 的小格（12-05 心月狐那张就是这样）
export async function imageSize(file, { signal } = {}) {
  try {
    const { stdout } = await exec('/usr/bin/sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', file], { timeout: 30_000, signal });
    const width = Number(stdout.match(/pixelWidth:\s*(\d+)/)?.[1]), height = Number(stdout.match(/pixelHeight:\s*(\d+)/)?.[1]);
    if (width && height) return { width, height };
  } catch {}
  const meta = await probe(file, { signal });
  return meta?.width ? { width: meta.width, height: meta.height } : null;
}

export async function probe(file, { signal } = {}) {
  try {
    const { stdout } = await exec(ffprobe, ['-v', 'error', '-protocol_whitelist', 'file', '-print_format', 'json', '-show_format', '-show_streams', file], { timeout: 60_000, signal });
    const info = JSON.parse(stdout);
    const v = info.streams?.find(s => s.codec_type === 'video');
    const a = info.streams?.find(s => s.codec_type === 'audio');
    const [n, d] = (v?.avg_frame_rate ?? v?.r_frame_rate ?? '0/1').split('/').map(Number);
    const rotate = Math.abs(Number(v?.tags?.rotate ?? v?.side_data_list?.find(x => x.rotation !== undefined)?.rotation ?? 0)) % 180 === 90;
    return {
      width: rotate ? v?.height : v?.width, height: rotate ? v?.width : v?.height,
      fps: d ? Math.round(n / d) : null,
      codec: v?.codec_name ?? null, audio: a?.codec_name ?? null,
      duration: Number(info.format?.duration) || null,
      hevc: v?.codec_name === 'hevc',
    };
  } catch {
    return null;
  }
}
