// 把页面读到的「喜欢」、作者作品交给本机的视频下载站。只连 127.0.0.1:8290，只许这两个地址。
const paths = { likes: 'douyin-likes/import', batches: 'batches/import' };
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg?.type !== 'vg-import' || !sender.tab || !/^https:\/\/www\.douyin\.com\//.test(sender.url ?? '')) return;
  const path = paths[msg.path ?? 'likes'];
  if (!path) return;
  fetch(`http://127.0.0.1:8290/api/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Video-Grab-Ext': '1' },
    body: JSON.stringify(msg.body),
  })
    .then(async r => { let j = null; try { j = await r.json(); } catch {} reply(r.ok ? { ok: true, ...j } : { ok: false, error: j?.error ?? `网站回了 ${r.status}` }); })
    .catch(() => reply({ ok: false, error: '连不上本机的视频下载站（没开？）' }));
  return true;
});
