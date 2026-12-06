import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, link, lstat, mkdir, open, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function loadKey(root) {
  const directory = join(root, '.secret');
  const path = join(directory, 'key');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await lstat(directory)).isDirectory()) throw new Error('.secret 需要普通目录');
  await chmod(directory, 0o700);
  try {
    return await readKey(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  // Publish a fully written key atomically so a simultaneous link or start sees the same key.
  const temporary = join(directory, `.key-${randomBytes(12).toString('hex')}`);
  await writeFile(temporary, randomBytes(32).toString('base64url') + '\n', { flag: 'wx', mode: 0o600 });
  try {
    await link(temporary, path);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  } finally {
    await unlink(temporary);
  }
  return readKey(path);
}

async function readKey(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 100) throw new Error('口令文件格式有误');
    await file.chmod(0o600);
    const key = (await file.readFile('utf8')).trim();
    if (!/^[a-zA-Z0-9_-]{43}$/.test(key)) throw new Error('口令文件格式有误');
    return key;
  } finally {
    await file.close();
  }
}

function localHost(host) {
  if (typeof host !== 'string') return false;
  const name = host.trim().toLowerCase().replace(/:\d+$/, '');
  return name === 'localhost' || name === '127.0.0.1' || name === '[::1]';
}

export function localRequest(request) {
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress) && localHost(request.headers.host);
}

// 登录 Cookie 里放的是从口令算出来的登录令牌，不是口令本身（第 12 轮审查：拿到 Cookie 的人不能拿它当口令去重设账号）。
// 以前发出去的 Cookie 里是口令本身，照样认，下次访问时换成令牌。
export function sessionToken(key) {
  return createHmac('sha256', key).update('video-grab 登录令牌 v1').digest('base64url');
}

export function authFor(key, enabled) {
  const same = (candidate, value) => {
    if (typeof candidate !== 'string' || candidate.length !== value.length) return false;
    const actual = Buffer.from(candidate), expected = Buffer.from(value);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  };
  const token = sessionToken(key);
  const cookieValue = request => (request.headers.cookie ?? '').split(';').map(part => part.trim().split('='))
    .filter(([name]) => name === 'vg_key').map(([, ...value]) => value.join('='));
  return {
    // 口令本身（登录、口令链接、用口令代替密码重设账号）
    matches: candidate => same(candidate, key),
    cookie: `vg_key=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`,
    // 带的还是旧 Cookie（里面是口令本身）：网站顺手换成令牌
    legacyCookie(request) {
      return enabled && cookieValue(request).some(value => same(value, key));
    },
    // 操作：关了口令的配置下也只许本机操作
    allowedToAct(request) {
      return enabled ? this.allowed(request) : localRequest(request);
    },
    allowed(request) {
      if (!enabled) return true;
      // 本机免口令只认「本机地址 + 本机主机名」：外部网页借 DNS 重绑定连回本机时，Host 是它自己的域名
      if (localRequest(request)) return true;
      return cookieValue(request).some(value => same(value, token) || same(value, key));
    },
  };
}

// 别的网页没法冒充本人发操作请求：要带只有本站页面会加的请求头（跨站带自定义头要先过 CORS 预检，本站不答应），
// 浏览器带了 Origin 的话也必须是本站地址。口令另外照常检查。
export function sameSiteRequest(request) {
  if (request.headers['x-video-grab'] !== '1') return false;
  const origin = request.headers.origin;
  if (origin === undefined) return true;
  const host = request.headers.host;
  return typeof host === 'string' && (origin === `http://${host}` || origin === `https://${host}`);
}

export async function readJson(request, limit = 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      request.resume();
      return null;
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return null;
  }
}

export async function loginKey(request) {
  const limit = 4 * 1024;
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      request.resume();
      return null;
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))?.key ?? null;
  } catch {
    return null;
  }
}
