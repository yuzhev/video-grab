// 生成主屏幕图标：深色底 + 蓝色渐变方块里一个下载箭头
import { chromium } from 'playwright-core';
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#b4c8ff"/><stop offset="1" stop-color="#5f86f0"/></linearGradient></defs><rect width="512" height="512" fill="#0b0c10"/><rect x="96" y="96" width="320" height="320" rx="84" fill="url(#g)"/><g fill="none" stroke="#0b0c10" stroke-width="34" stroke-linecap="round" stroke-linejoin="round"><path d="M256 168v138"/><path d="m194 248 62 62 62-62"/><path d="M180 352h152"/></g></svg>`;
const b = await chromium.launch();
const p = await b.newPage();
for (const size of [180, 192, 512]) {
  await p.setViewportSize({ width: size, height: size });
  await p.setContent(`<style>html,body{margin:0}</style><img src="data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}" width="${size}" height="${size}" style="display:block">`);
  await p.screenshot({ path: new URL(`../web/icon-${size}.png`, import.meta.url).pathname });
}
await b.close();
