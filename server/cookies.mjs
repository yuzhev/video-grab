// 各平台的登录 Cookie：本人在网页「设置」里自己贴（只存在这台 Mac 的 data/cookies.json，权限 0600，
// 页面上只显示「贴过了、什么时候贴的、有几项」，不回显内容）。
// B 站不贴只能拿 480P；抖音、小红书不贴也能下，贴了能看仅登录可见的内容。
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWrite } from './files.mjs';

export const platforms = ['bilibili', 'douyin', 'xhs', 'weibo', 'x'];
const domains = { bilibili: '.bilibili.com', douyin: '.douyin.com', xhs: '.xiaohongshu.com', weibo: '.weibo.com', x: '.x.com' };
const maxLength = 16 * 1024;
const sensitive = /^(SUB|SUBP|ALF|SSOLoginState|SESSDATA|DedeUserID__ckMd5|sessionid|sessionid_ss|sid_tt|sid_guard|uid_tt|uid_tt_ss|sid_ucp_v1|ssid_ucp_v1|web_session|a1|id_token)$/i;

// 接受浏览器开发者工具里复制出来的「Cookie:」那一行，或者 a=b; c=d 这样的串
export function parseCookie(text) {
  if (typeof text !== 'string') return null;
  const value = text.replace(/[\r\n\t]+/g, ' ').trim().replace(/^cookie\s*:\s*/i, '');
  if (!value || value.length > maxLength || /[\x00-\x1f\x7f]/.test(value)) return null;
  const pairs = [];
  for (const part of value.split(';')) {
    const at = part.indexOf('=');
    if (at <= 0) continue;
    const name = part.slice(0, at).trim();
    const val = part.slice(at + 1).trim();
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) continue;
    if (/[\s;,"\\]/.test(val.replace(/^"|"$/g, ''))) continue;
    pairs.push({ name, value: val });
  }
  return pairs.length ? pairs : null;
}

export class CookieStore {
  #path;
  #data = {};   // platform -> { pairs, updatedAt, check }
  constructor(dataDir) { this.#path = join(dataDir, 'cookies.json'); }

  async load() {
    try {
      const saved = JSON.parse(await readFile(this.#path, 'utf8'));
      for (const name of platforms) {
        const entry = saved?.[name];
        if (Array.isArray(entry?.pairs) && entry.pairs.length) this.#data[name] = entry;
      }
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn('cookies.json 读不了，当成没贴过：', error.code ?? error.message);
    }
    return this;
  }

  pairs(platform) { return this.#data[platform]?.pairs ?? []; }

  header(platform) { return this.pairs(platform).map(p => `${p.name}=${p.value}`).join('; '); }

  // 给无头浏览器用
  // 登录凭据设成 HttpOnly，平台页面的脚本读不到（审查第 1 轮第 8 条）
  forBrowser(platform, domain = domains[platform]) {
    return this.pairs(platform).map(p => ({ name: p.name, value: p.value, domain, path: '/', secure: true, sameSite: 'Lax', httpOnly: sensitive.test(p.name) }));
  }

  get view() {
    return Object.fromEntries(platforms.map(name => {
      const entry = this.#data[name];
      return [name, entry ? { set: true, count: entry.pairs.length, updatedAt: entry.updatedAt, check: entry.check ?? null } : { set: false }];
    }));
  }

  // 改动排队一个一个来；先写盘成功再改内存。返回这一版的号，检查结果对得上号才记（审查第 1 轮第 11 条）
  async set(platform, pairs) {
    return this.#change(data => { data[platform] = { pairs, updatedAt: new Date().toISOString(), check: null, version: (this.#version += 1) }; })
      .then(() => this.#data[platform].version);
  }

  async setCheck(platform, version, check) {
    return this.#change(data => { if (data[platform]?.version === version) data[platform].check = check; });
  }

  async clear(platform) {
    return this.#change(data => { delete data[platform]; });
  }

  #version = 0;
  #queue = Promise.resolve();
  #change(edit) {
    const run = this.#queue.then(async () => {
      const next = structuredClone(this.#data);
      edit(next);
      await atomicWrite(this.#path, JSON.stringify(next));
      this.#data = next;
    });
    this.#queue = run.catch(() => {});
    return run;
  }
}
