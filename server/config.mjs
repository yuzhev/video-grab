import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../', import.meta.url));

export async function loadConfig(env = process.env) {
  let saved = {};
  try { saved = JSON.parse(await readFile(resolve(root, 'config.json'), 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw new Error(`读不到 config.json：${error.message}`); }
  const port = Number(env.PORT ?? saved.port ?? 8290);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('port 需要 1–65535');
  const auth = String(env.AUTH ?? saved.auth ?? 'true');
  if (!['true', 'false', '1', '0'].includes(auth)) throw new Error('auth 需要 true 或 false');
  return { root, port, host: env.HOST ?? saved.host ?? '0.0.0.0', auth: auth === 'true' || auth === '1', dataDir: resolve(root, env.DATA_DIR ?? saved.dataDir ?? 'data') };
}
