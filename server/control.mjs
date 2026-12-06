import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { loadKey } from './auth.mjs';
import { loadConfig } from './config.mjs';

const exec = promisify(execFile);
const maxLogSize = 5 * 1024 * 1024;

async function optional(action) {
  try {
    return await action();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

async function run(command, config) {
  const runDir = join(config.root, '.run');
  const pidPath = join(runDir, 'server.pid');
  const readyPath = join(runDir, 'server.ready');
  const main = join(config.root, 'server', 'main.mjs');

  async function isManaged(pid) {
    if (!Number.isSafeInteger(pid) || pid < 2) return false;
    try {
      const { stdout } = await exec('/bin/ps', ['-ww', '-p', String(pid), '-o', 'command=']);
      return stdout.trim().endsWith(` ${main} --managed`);
    } catch (error) {
      if (error.code === 1 && !error.stderr?.trim()) return false;
      throw error;
    }
  }

  async function activePid() {
    const pid = Number((await optional(() => readFile(pidPath, 'utf8')))?.trim());
    return await isManaged(pid) ? pid : null;
  }

  async function ready(pid) {
    const content = await optional(() => readFile(readyPath, 'utf8'));
    try {
      const info = JSON.parse(content);
      return info?.pid === pid && Number.isInteger(info.port) ? info : null;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return null;
    }
  }

  async function stop() {
    const pid = await activePid();
    if (!pid) {
      await optional(() => unlink(pidPath));
      await optional(() => unlink(readyPath));
      console.log('视频下载服务没在跑');
      return;
    }
    try {
      process.kill(pid, 'SIGTERM');
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
    const deadline = performance.now() + 15_000;   // 服务自己 8 秒内一定退出
    while (await isManaged(pid)) {
      if (performance.now() >= deadline) throw new Error(`视频下载服务仍在退出（进程 ${pid}）`);
      await delay(100);
    }
    await optional(() => unlink(pidPath));
    await optional(() => unlink(readyPath));
    console.log('视频下载服务已停止');
  }

  async function start() {
    const active = await activePid();
    if (active) {
      console.log(`视频下载服务已经在跑（进程 ${active}）`);
      return;
    }
    await optional(() => unlink(pidPath));
    await optional(() => unlink(readyPath));
    const logDir = join(config.root, 'logs');
    const logPath = join(logDir, 'server.log');
    await mkdir(logDir, { recursive: true, mode: 0o700 });
    const previous = await optional(() => stat(logPath));
    if (previous?.size > maxLogSize) await rename(logPath, logPath + '.1');
    const log = await open(logPath, 'a', 0o600);
    let child;
    try {
      child = spawn('/usr/bin/nohup', [process.execPath, main, '--managed'], {
        cwd: config.root,
        detached: true,
        stdio: ['ignore', log.fd, log.fd],
      });
      await once(child, 'spawn');
      child.unref();
    } finally {
      await log.close();
    }
    const pid = child.pid;
    try {
      await writeFile(pidPath, `${pid}\n`, { mode: 0o600 });
      const deadline = performance.now() + 8_000;
      while (performance.now() < deadline && child.exitCode === null && child.signalCode === null) {
        const info = await ready(pid);
        if (info && await isManaged(pid)) {
          console.log(`视频下载服务已启动（端口 ${info.port}，进程 ${pid}）`);
          return;
        }
        await delay(100);
      }
      throw new Error('视频下载服务未能启动，请查看 logs/server.log');
    } catch (error) {
      if (await isManaged(pid)) child.kill('SIGTERM');
      else await optional(() => unlink(pidPath));
      throw error;
    }
  }

  if (command === 'status') {
    const pid = await activePid();
    const info = pid && await ready(pid);
    if (info) console.log(`视频下载服务在跑（端口 ${info.port}，进程 ${pid}）`);
    else if (pid) console.log(`视频下载服务正在启动或退出（端口 ${config.port}，进程 ${pid}）`);
    else console.log(`视频下载服务没在跑（端口 ${config.port}）`);
    return;
  }

  if (command === 'link') {
    for (const name of ['en1', 'en0']) {
      const address = await exec('/usr/sbin/ipconfig', ['getifaddr', name], { timeout: 2_000 })
        .then(result => result.stdout.trim(), () => '');
      if (!address) continue;
      const key = await loadKey(config.root);
      console.log(`http://${address}:${config.port}/?k=${key}`);
      return;
    }
    throw new Error('从 en1 和 en0 都没有查到局域网地址');
  }

  await mkdir(runDir, { recursive: true, mode: 0o700 });
  const lock = join(runDir, 'control.lock');
  try {
    // macOS shlock uses an atomic lock and reclaims it if the owner exited.
    await exec('/usr/bin/shlock', ['-f', lock, '-p', String(process.pid)]);
  } catch (error) {
    if (error.code === 1) throw new Error('另一条启动或停止命令还在处理');
    throw error;
  }
  try {
    if (command === 'stop' || command === 'restart') await stop();
    if (command === 'start' || command === 'restart') await start();
  } finally {
    await unlink(lock);
  }
}

const command = process.argv[2];
if (!['start', 'stop', 'restart', 'status', 'link'].includes(command) || process.argv.length !== 3) {
  console.error('用法：bin/video-grab start | stop | restart | status | link');
  process.exitCode = 1;
} else {
  try {
    await run(command, await loadConfig());
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
