import { once } from 'node:events';
import { createServer } from 'node:http';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Account } from './account.mjs';
import { loadKey } from './auth.mjs';
import { closeBrowser } from './browser.mjs';
import { loadConfig } from './config.mjs';
import { CookieStore } from './cookies.mjs';
import { createHandler } from './http.mjs';
import { Jobs } from './jobs.mjs';
import { Watches } from './watch.mjs';
import { LikesManager } from './likes-manager.mjs';
import { XhsAccounts, XhsLogin } from './xhs-accounts.mjs';
import { DouyinLogin } from './douyin-login.mjs';
import { WeiboLogin } from './weibo-login.mjs';
import { DouyinLikes } from './douyin-likes.mjs';
import { Batches } from './batches.mjs';

try {
  const config = await loadConfig();
  const key = await loadKey(config.root);
  const account = await new Account(config.dataDir).load();
  const cookies = await new CookieStore(config.dataDir).load();
  const jobs = await new Jobs(config.dataDir, cookies).load();
  const watches = await new Watches(config.dataDir, cookies, jobs).load();
  const xhsAccounts = await new XhsAccounts(config.dataDir).load(cookies);
  const likes = await new LikesManager(config.dataDir, xhsAccounts, jobs).load();
  const xhsLogin = new XhsLogin(xhsAccounts);
  const douyinLogin = new DouyinLogin(cookies);
  const weiboLogin = new WeiboLogin(cookies);
  const douyinLikes = await new DouyinLikes(config.dataDir, jobs).load();
  const batches = await new Batches(config.dataDir, jobs, cookies).load();
  const server = createServer(createHandler({ root: config.root, key, authEnabled: config.auth, account, cookies, jobs, watches, likes, xhsAccounts, xhsLogin, douyinLogin, weiboLogin, douyinLikes, batches }));
  // 只限收请求（登录这类小请求 30 秒内要收完）；往外传大文件不受这个限制（审查第 1 轮第 6 条）
  server.requestTimeout = 30_000;
  server.headersTimeout = 20_000;
  const cleanup = setInterval(() => jobs.cleanup().catch(() => {}), 3600_000);
  // 关服务（审查第 4 轮第 4 条）：先不收新请求，再取消正在查的主页和正在下的任务（都能立刻放弃），
  // 等写盘收尾；8 秒还没收完就直接退出，保证开关脚本的「重启」不会因为等不到而失败。
  let closing = false;
  const closed = async () => {
    if (closing) return;
    closing = true;
    setTimeout(() => { console.error('关服务超过 8 秒，直接退出'); process.exit(0); }, 8_000).unref();
    clearInterval(cleanup);
    server.close();
    await Promise.all([
      watches.stop().catch(error => console.error('关服务时关注没收好尾', error.message)),
      likes.shutdown().catch(error => console.error('关服务时点赞清理没收好尾', error.message)),
      douyinLikes.shutdown().catch(() => {}),
      batches.shutdown().catch(() => {}),
      jobs.stop().catch(error => console.error('关服务时任务没收好尾', error.message)),
    ]);
    server.closeAllConnections?.();
    await closeBrowser();
    process.exit(0);
  };
  process.once('SIGINT', closed);
  process.once('SIGTERM', closed);
  server.listen(config.port, config.host);
  await once(server, 'listening');
  if (process.argv[2] === '--managed') {
    await writeFile(join(config.root, '.run', 'server.ready'), JSON.stringify({ pid: process.pid, port: server.address().port }), { mode: 0o600 });
  }
  watches.start();
  console.log(`视频下载服务正在监听 ${config.host}:${config.port}`);
} catch (error) {
  console.error('视频下载服务启动失败', error);
  process.exitCode = 1;
}
