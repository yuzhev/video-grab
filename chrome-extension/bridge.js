// 页面里（main.js）不能直接用插件接口：经这里转给 bg.js
window.addEventListener('message', e => {
  if (e.source !== window || e.data?.vg !== 'to-ext' || typeof e.data.id !== 'string') return;
  const { id, body, path } = e.data;
  chrome.runtime.sendMessage({ type: 'vg-import', body, path }, reply => {
    window.postMessage({ vg: 'from-ext', id, reply: reply ?? { ok: false, error: chrome.runtime.lastError?.message ?? '插件没回话' } }, location.origin);
  });
});
