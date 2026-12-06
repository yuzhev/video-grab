import { extract } from '../server/extract.mjs';
import { CookieStore } from '../server/cookies.mjs';
import { findLink } from '../server/platforms.mjs';
import { closeBrowser } from '../server/browser.mjs';
const cookies = await new CookieStore('/nonexistent').load();
for (const text of process.argv.slice(2)) {
  const url = findLink(text);
  try {
    const plan = await extract(url, cookies, { log: console.log });
    console.log(JSON.stringify({ ...plan, parts: plan.parts?.map(p => ({ kind: p.kind, n: p.sources.length, first: p.sources[0].label + ' ' + p.sources[0].url.slice(0, 80) })), images: plan.images?.map(i => ({ n: i.sources.length, first: i.sources[0].label + ' ' + i.sources[0].url.slice(0, 70), live: i.live.length })) }, null, 1));
  } catch (e) { console.log('ERR', url, e.constructor.name, e.message); }
}
await closeBrowser();
