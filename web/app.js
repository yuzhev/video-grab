'use strict';
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const names = { douyin: '抖音', xhs: '小红书', bilibili: 'B站', weibo: '微博', x: 'X' };
const coarse = matchMedia('(pointer: coarse)').matches;
// 在 iPhone App 里打开（App 会自动存相册）：不显示「存到相册」「下载」，改成标「已存进相册 / 等着存」
const inApp = !!window.__videoGrabApp;
if (inApp) document.documentElement.classList.add('in-app');
const appSaved = () => new Set(window.__appSaved ?? []);
window.__appRefresh = () => { lastHtml = ''; render(); };
window.__appReload = () => refresh();   // App 下完一条后叫网页刷新下载记录
// 手机上能不能直接调系统分享面板存视频（要 https）
const canShareFiles = (() => {
  try { return !inApp && coarse && !!navigator.canShare?.({ files: [new File(['x'], 'a.mp4', { type: 'video/mp4' })] }); } catch { return false; }
})();
const shareLimit = 1.5 * 1024 ** 3;

let state = { jobs: [], cookies: {}, account: {} };
const saving = new Map();   // 任务 id -> { phase: 'loading'|'ready'|'shared', pct, file, abort }
const trash = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16"/><path d="M10 11v6M14 11v6"/><path d="M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12"/><path d="M9 7V4h6v3"/></svg>';
let pollTimer = null;

function dropSaving(id) {
  saving.get(id)?.abort?.abort();
  saving.delete(id);
}

async function api(url, options = {}) {
  const r = await fetch(url, { ...options, headers: { 'Content-Type': 'application/json', 'X-Video-Grab': '1', ...(options.headers ?? {}) } }).catch(() => null);
  const data = r ? await r.json().catch(() => ({})) : {};
  if (r?.status === 401 && url !== '/api/login') { showLogin(); return { ok: false, status: 401, data, error: '' }; }
  return { ok: !!r?.ok, status: r?.status ?? 0, data, error: r ? data.error || '没成功，请再试一次' : '连不上服务，请稍后再试' };
}

// ---------- 登录 ----------
let loginMode = 'account', loginHasAccount = true;
function setLoginMode(mode) {
  loginMode = mode;
  $('#login-account').hidden = mode !== 'account';
  $('#login-key').hidden = mode !== 'key';
  $('#login-key-tip').textContent = '粘贴访问口令，或直接打开带口令的链接。' + (loginHasAccount ? '' : '登录后可在右上角「设置」里设账号密码。');
  $('#login-switch').textContent = mode === 'account' ? '忘了密码？用口令登录' : '用账号密码登录';
  $('#login-switch').hidden = !loginHasAccount;
  $('#login-err').hidden = true;
}
async function showLogin() {
  clearTimeout(pollTimer);
  $('#boot').hidden = true;
  $('#app').hidden = true;
  const info = await fetch('/api/login-info').then(r => r.json()).catch(() => null);
  loginHasAccount = !info || !!info.account;
  $('#login').hidden = false;
  setLoginMode(loginHasAccount ? 'account' : 'key');
}
const loginErr = text => { $('#login-err').textContent = text; $('#login-err').hidden = !text; };
$('#login-switch').addEventListener('click', () => setLoginMode(loginMode === 'account' ? 'key' : 'account'));
$('#login-form').addEventListener('submit', async e => {
  e.preventDefault();
  const body = loginMode === 'key' ? { key: $('#key').value.trim() } : { username: $('#l-user').value, password: $('#l-pass').value };
  if (loginMode === 'key' && !body.key) return loginErr('请粘贴口令');
  if (loginMode === 'account' && (!body.username.trim() || !body.password)) return loginErr('请输入用户名和密码');
  $('#login-go').disabled = true;
  const r = await api('/api/login', { method: 'POST', body: JSON.stringify(body) });
  $('#login-go').disabled = false;
  if (!r.ok) return loginErr(r.error);
  $('#login').hidden = true;
  start();
});

// ---------- 刷新 ----------
async function refresh() {
  clearTimeout(pollTimer);
  const r = await api('/api/state');
  if (r.status === 401) return;
  if (!r.ok && $('#app').hidden) {
    $('#boot').textContent = '连不上服务，几秒后自动重试…';
    pollTimer = setTimeout(refresh, 4000);
    return;
  }
  if (r.ok) {
    state = r.data;
    // 别处删掉、过期清掉的视频：停掉传输、放掉手机里的文件（复审第 10 条）
    for (const id of [...saving.keys()]) if (!state.jobs.some(j => j.id === id && j.status === 'done')) dropSaving(id);
    $('#boot').hidden = true;
    $('#app').hidden = false;
    render();
  }
  const busy = state.jobs.some(j => !['done', 'failed'].includes(j.status)) || (state.watches ?? []).some(w => w.checking) || (Array.isArray(state.likes) && state.likes.some(l => ['listing', 'running', 'resting'].includes(l.status))) || !!state.douyinLikes?.running || (state.batches ?? []).some(b => !b.paused && (b.listing === 'reading' || b.waiting > 0));
  if (!document.hidden) pollTimer = setTimeout(refresh, busy ? 1000 : 6000);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && !$('#app').hidden) refresh(); });

function start() {
  $('#boot').hidden = false;
  refresh();
}

// ---------- 粘贴、下载 ----------
const link = $('#link');
const grow = () => { link.style.height = 'auto'; link.style.height = Math.min(link.scrollHeight, 120) + 'px'; };
// 框里空着时主按钮是「粘贴并下载」，有字了换成「下载」
const swapPrimary = () => {
  const typed = !!link.value.trim() || $('#paste').hidden;
  $('#go').classList.toggle('primary', typed);
  $('#paste').classList.toggle('primary', !typed);
};
link.addEventListener('input', () => { grow(); swapPrimary(); $('#add-msg').hidden = true; });
link.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('#add').requestSubmit(); } });
if (navigator.clipboard?.readText) {
  $('#paste').hidden = false;
  swapPrimary();
  $('#paste').addEventListener('click', async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (!text.trim()) return toast('剪贴板是空的');
      link.value = text.trim();
      grow();
      $('#add').requestSubmit();
    } catch { link.focus(); toast('没读到剪贴板，点上面输入框手动粘贴'); }
  });
}
$('#add').addEventListener('submit', async e => {
  e.preventDefault();
  const text = link.value.trim();
  if (!text) { link.focus(); return; }
  // 在 App 里：交给 App，手机直接从平台下（本人 12-05：「直接下到手机里」）
  if (inApp && window.webkit?.messageHandlers?.videoGrab) {
    window.webkit.messageHandlers.videoGrab.postMessage({ action: 'download', text });
    link.value = '';
    grow();
    swapPrimary();
    link.blur();
    toast('开始下载到手机，进度看底部');
    return;
  }
  $('#go').disabled = true;
  const r = await api('/api/jobs', { method: 'POST', body: JSON.stringify({ text }) });
  $('#go').disabled = false;
  if (!r.ok) { $('#add-msg').textContent = r.error; $('#add-msg').hidden = false; return; }
  link.value = '';
  grow();
  swapPrimary();
  link.blur();
  refresh();
});

// ---------- 列表 ----------
const mb = n => n >= 1024 ** 3 ? (n / 1024 ** 3).toFixed(2) + ' GB' : (n / 1024 ** 2).toFixed(n >= 100 * 1024 ** 2 ? 0 : 1) + ' MB';
const dur = s => { s = Math.round(s); const m = Math.floor(s / 60); return m >= 60 ? `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}` : `${m}:${String(s % 60).padStart(2, '0')}`; };
function resLabel(meta) {
  const short = Math.min(meta.width, meta.height);
  if (short >= 4000) return '8K';
  if (short >= 2000) return '4K';
  if (short >= 1400) return '2K';
  return short + 'P';
}
function when(t) {
  const d = new Date(t), now = new Date();
  const hm = d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  if (d.toDateString() === now.toDateString()) return hm;
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return '昨天 ' + hm;
  return `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
}
const statusText = { queued: '排队中', parsing: '正在找最清楚的版本…', downloading: '下载中', merging: '正在合成画面和声音…' };
const short = n => n >= 1024 ** 3 ? (n / 1024 ** 3).toFixed(2) : String(Math.round(n / 1024 ** 2));

function card(job) {
  const gone = job.status === 'done' && job.phoneSaved;   // 已存进手机：Mac 上的文件删了
  const done = job.status === 'done' && !gone, failed = job.status === 'failed';
  const title = job.title || (failed ? `${names[job.platform] ?? ''}视频` : '正在读取视频信息…');
  const specs = [];
  const pics = job.kind === 'images';
  if (gone) {
    if (pics && job.meta?.count) specs.push(`<span class="spec hi">图文 ${job.meta.count} 张</span>`);
    else if (job.meta?.width) specs.push(`<span class="spec hi">${resLabel(job.meta)}</span>`);
    if (job.meta?.duration) specs.push(`<span class="spec">${dur(job.meta.duration)}</span>`);
    if (job.size) specs.push(`<span class="spec">${mb(job.size)}</span>`);
  } else if (done && pics && job.meta) {
    specs.push(`<span class="spec hi">图文 ${job.meta.count} 张</span>`);
    if (job.quality === '原图') specs.push('<span class="spec hi">原图</span>');
    if (job.meta.lives) specs.push(`<span class="spec">实况 ${job.meta.lives}</span>`);
    specs.push(`<span class="spec">${mb(job.size)}</span>`);
    if (!coarse && job.meta.width) specs.push(`<span class="spec">最大 ${job.meta.width}×${job.meta.height}</span>`);
  } else if (done && job.meta) {
    specs.push(`<span class="spec hi" title="${job.meta.width}×${job.meta.height}">${resLabel(job.meta)}</span>`);
    if (job.quality === '原片') specs.push('<span class="spec hi">原文件</span>');
    if (job.meta.fps && job.meta.fps > 30) specs.push(`<span class="spec">${job.meta.fps} 帧</span>`);
    if (job.meta.duration) specs.push(`<span class="spec">${dur(job.meta.duration)}</span>`);
    specs.push(`<span class="spec">${mb(job.size)}</span>`);
    if (!coarse) specs.push(`<span class="spec">${job.meta.width}×${job.meta.height}</span>`);
  }
  const del = (label = '删除') => `<button class="btn small ghost del icon" data-act="del" title="${label}" aria-label="${label}">${trash}</button>`;
  let body = '', tip = '';
  if (gone) {
    body = `<div class="c-acts"><span class="chip-saved">✓ ${job.archived ? (job.archived === '搬运中' ? '正在搬到硬盘或 Windows' : `已存到${esc(job.archived)}`) : `已存进手机${job.phone ? '（手机直接下的）' : ''}`}</span>${del()}</div>`;
  } else if (done) {
    const s = saving.get(job.id);
    const acts = [];
    if (inApp) {
      acts.push(appSaved().has(job.id) ? '<span class="chip-saved">✓ 已存进相册</span>' : '<span class="chip-wait">等着存进相册</span>');
    } else if (canShareFiles && job.size <= shareLimit) {
      if (!s) acts.push('<button class="btn small primary" data-act="save">存到相册</button>');
      else if (s.phase === 'loading') { acts.push(`<button class="btn small primary" disabled>传到手机 ${s.pct}%</button>`); tip = '<p class="c-tip">传好后需再点一次保存</p>'; }
      else if (s.phase === 'ready') { acts.push('<button class="btn small ready" data-act="save">去存相册</button>'); tip = `<p class="c-tip ok">已传到手机，点「去存相册」→ 选「${pics ? `存储 ${job.files.length} 项` : '存储视频'}」</p>`; }
      else acts.push('<button class="btn small" data-act="save">再存一次</button>');
    } else if (canShareFiles) {
      tip = '<p class="c-tip">超过 1.5 GB 不能直接存相册，点「下载文件」后在「文件」App 里存</p>';
    }
    if (inApp) { /* App 会自动存，不用下载按钮 */ }
    else if (pics) acts.push(`<button class="btn small${canShareFiles && job.size <= shareLimit ? '' : ' primary'}" data-act="zip">${coarse ? '下载压缩包' : '下载全部'}</button>`);
    else acts.push(`<a class="btn small${canShareFiles && job.size <= shareLimit ? '' : ' primary'}" href="/files/${job.id}?dl=1" download="${esc(job.filename)}">下载文件</a>`);
    if (!coarse) acts.push(`<button class="btn small" data-act="play">${pics ? '查看' : '播放'}</button>`);
    acts.push(del());
    body = `${tip}<div class="c-acts">${acts.join('')}</div>`;
  } else if (failed) {
    body = `<p class="c-err">${esc(job.error || '没下成')}</p>
      <div class="c-acts"><button class="btn small" data-act="retry">重试</button>${del()}</div>`;
  } else {
    const p = job.progress;
    const pct = p?.total ? Math.min(100, Math.round(p.done / p.total * 100)) : null;
    const right = job.status === 'downloading' && p ? (p.unit === 'images' ? `第 ${Math.min(p.done + 1, p.total)} / ${p.total} 张` : p.total ? `${short(p.done)} / ${mb(p.total)}` : mb(p.done)) : '';
    body = `<div class="c-status"><span>${statusText[job.status] ?? ''}${pct !== null && job.status === 'downloading' ? ` ${pct}%` : ''}</span><span>${right}</span></div>
      <div class="bar${pct === null ? ' indet' : ''}"><i style="width:${pct ?? 0}%"></i></div>
      <div class="c-acts"><button class="btn small ghost del" data-act="del">取消</button></div>`;
  }
  const needCookie = job.platform === 'bilibili' && !state.cookies?.bilibili?.set;
  const notes = (job.notes ?? []).map(n => `<p class="c-note">${esc(n)}${needCookie && /Cookie/.test(n) ? ' <button class="link-btn inline" type="button" data-open-settings>去设置</button>' : ''}</p>`).join('');
  const thumb = job.cover ? `<img src="/covers/${job.id}" alt="" loading="lazy">` : `<span class="ph">${names[job.platform] ?? ''}</span>`;
  return `<article class="card${failed ? ' is-failed' : ''}" data-id="${job.id}">
    <button class="thumb${done ? (pics ? ' viewable' : ' playable') : ''}" ${done ? 'data-act="play"' : 'tabindex="-1"'} aria-label="${pics ? '查看图片' : '播放'}">${thumb}${done && pics ? `<span class="count">${job.meta?.count ?? ''}</span>` : ''}</button>
    <div class="c-main">
      <div class="c-top"><span class="badge p-${esc(job.platform)}">${names[job.platform] ?? ''}</span>${job.watch ? `<span class="chip-auto" title="关注主页自动下载">自动 · ${esc(job.watch.name || '关注的主页')}</span>` : ''}<span class="c-time">${when(job.created)}</span></div>
      <h3 class="c-title">${esc(title)}</h3>
      ${job.author ? `<p class="c-author">${esc(job.author)}</p>` : ''}
      ${specs.length ? `<div class="c-specs">${specs.join('')}</div>` : ''}
      ${notes}
      ${body}
    </div>
  </article>`;
}

// ---------- 关注主页 ----------
function watchCard(w) {
  const name = w.name || (w.ready ? '' : '正在读取主页…');
  const lines = [];
  if (w.paused) lines.push('已暂停');
  else if (w.checking) lines.push('正在查…');
  else {
    if (w.lastOk) lines.push(`${when(w.lastOk)} 查过`);
    if (w.nextCheck) lines.push(`约 ${new Date(w.nextCheck).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })} 再查`);
  }
  if (w.downloaded) lines.push(`已自动下 <b>${w.downloaded}</b> 条`);
  if (w.waiting) lines.push(`<b>${w.waiting}</b> 条等着下`);
  return `<div class="watch${w.error ? ' is-err' : ''}" data-wid="${w.id}">
    <div class="w-top"><span class="badge p-${esc(w.platform)}">${names[w.platform] ?? ''}</span><span class="w-name">${esc(name || w.input)}</span></div>
    <p class="w-meta">${lines.join(' · ')}</p>
    ${w.error ? `<p class="w-err">${esc(w.error)}</p>` : ''}
    <div class="w-acts">
      <button class="btn small" data-wact="check" ${w.checking || w.paused ? 'disabled' : ''}>现在查</button>
      <button class="btn small ghost" data-wact="${w.paused ? 'resume' : 'pause'}">${w.paused ? '继续' : '暂停'}</button>
      <button class="btn small ghost del icon" data-wact="del" title="不再关注" aria-label="不再关注">${trash}</button>
    </div>
  </div>`;
}
let lastWatches = '';
function renderWatches() {
  const html = (state.watches ?? []).map(watchCard).join('');
  if (html !== lastWatches) { $('#watches').innerHTML = html; lastWatches = html; }
}
$('#watch-add').addEventListener('submit', async e => {
  e.preventDefault();
  const input = $('#watch-input'), msg = $('#watch-msg');
  const text = input.value.trim();
  if (!text) { input.focus(); return; }
  $('#watch-go').disabled = true;
  msg.hidden = true;
  const r = await api('/api/watches', { method: 'POST', body: JSON.stringify({ text }) });
  $('#watch-go').disabled = false;
  if (!r.ok) { msg.textContent = r.error; msg.hidden = false; return; }
  input.value = '';
  toast('关注好了。主页上已有的不下，之后发的新视频会自动下载');
  refresh();
});
$('#watch-input').addEventListener('input', () => { $('#watch-msg').hidden = true; });
$('#watches').addEventListener('click', async e => {
  const btn = e.target.closest('[data-wact]');
  if (!btn) return;
  const id = btn.closest('[data-wid]').dataset.wid, act = btn.dataset.wact;
  if (act === 'del') {
    if (!await ask('不再关注这个主页？', '已下载的视频不受影响', '不再关注')) return;
    await api(`/api/watches/${id}`, { method: 'DELETE' });
  } else {
    const r = await api(`/api/watches/${id}/${act}`, { method: 'POST' });
    if (!r.ok) toast(r.error);
    else if (act === 'check') toast('开始查了，要等十几秒');
  }
  refresh();
});

// ---------- 下载整个主页 ----------
let lastBatches = '';
function batchCard(b) {
  const n = x => Number(x).toLocaleString('zh-CN');
  const handled = b.done + b.had + b.skipped + b.failed;
  const listed = b.listing === 'done';
  // 列表读完后按实际读到的算（作者删过、设私密的作品会让「共约」比读到的多，进度条会一直到不了头）
  const all = listed ? b.found : Math.max(b.found, b.total ?? 0);
  const pct = all ? Math.min(100, handled / all * 100) : 0;
  const head = listed ? `共 ${n(b.found)} 条` : b.total && b.total > b.found ? `已读 ${n(b.found)} / 约 ${n(b.total)} 条` : `已读 ${n(b.found)} 条`;
  const stats = [];
  if (b.done) stats.push(`下好 <b>${n(b.done)}</b>`);
  if (b.had) stats.push(`已下过 <b>${n(b.had)}</b>`);
  if (b.waiting) stats.push(`还剩 <b>${n(b.waiting)}</b>`);
  if (b.skipped) stats.push(`<span title="抖音超过 5 分钟的视频">跳过 <b>${n(b.skipped)}</b></span>`);
  if (b.failed) stats.push(`<span class="b-bad">没下成 <b>${n(b.failed)}</b></span>`);
  const cur = b.current ?? [];
  const err = b.listing === 'error' ? b.listError : b.error;
  let status;
  if (b.paused) status = '已暂停' + (listed ? '' : ' · 列表未读完');
  else if (listed && !b.waiting) status = b.failed ? `已处理完，有 ${n(b.failed)} 条没下成` : b.done ? '全部完成' : b.had ? '以前都下过了，没有新视频' : '没有可下的视频';
  else if (cur.length) status = cur.length > 1 ? `正在下：${cur[0]} 等 ${cur.length} 条` : `正在下：${cur[0]}`;
  else if (listed) status = '列表已读完，排队等待下载';
  else if (b.listing === 'reading') status = '正在读作品列表…';
  else if (b.listing === 'error') status = '读取作品列表出错';
  else status = b.platform === 'douyin' ? '等待 Chrome 插件读列表（需在 这台 Mac 的 Chrome 开着抖音网页）' : '排队等待读列表';
  const where = (b.dest === 'disk' ? `目录：${b.folder ?? '硬盘'}` : '由 iPhone App 自动存相册') + (b.bytes ? ` · 已下 ${gb(b.bytes)}` : '');
  const name = b.name || (b.platform === 'bilibili' && /^\d+$/.test(b.input) ? `UP 主 ${b.input}` : '正在读取作者名…');
  const resume = b.paused ? '继续' : b.listing === 'error' ? '重试读取' : null;
  const finished = listed && !b.waiting;
  return `<div class="watch${err ? ' is-err' : ''}" data-bid="${b.id}" data-busy="${finished ? '' : '1'}">
    <div class="w-top"><span class="badge p-${esc(b.platform)}">${names[b.platform] ?? ''}</span><span class="w-name" title="${esc(b.input)}">${esc(name)}</span><span class="b-dest">${b.dest === 'disk' ? '存硬盘' : '存手机'}</span></div>
    <div class="b-bar"><span>${head}</span><span class="muted">${Math.floor(pct)}%</span></div>
    <div class="bar${!b.found && b.listing === 'reading' ? ' indet' : ''}"><i style="width:${pct.toFixed(1)}%"></i></div>
    ${stats.length ? `<p class="w-meta b-stats">${stats.join(' · ')}</p>` : ''}
    <p class="w-meta b-status" title="${esc(cur.join('、'))}">${esc(status)}</p>
    <p class="w-meta">${esc(where)}</p>
    ${err ? `<p class="w-err">${esc(err)}</p>` : ''}
    ${b.failures?.length ? `<details class="l-fail" data-fid="${b.id}"${openFails.has(b.id) ? ' open' : ''}><summary>没下成的 ${n(b.failed)} 条${b.failed > 5 ? '（最近 5 条）' : ''}</summary><ul>${b.failures.map(f => `<li>${esc(f.title)}：${esc(f.error ?? '')}</li>`).join('')}</ul></details>` : ''}
    <div class="w-acts">
      ${finished ? '' : `<button class="btn small ghost" data-bact="${resume ? 'resume' : 'pause'}">${resume ?? '暂停'}</button>`}
      ${b.failed ? `<button class="btn small ghost" data-bact="retry">重试失败 (${n(b.failed)})</button>` : ''}
      <button class="btn small ghost del icon" data-bact="del" title="删除记录" aria-label="删除记录">${trash}</button>
    </div>
  </div>`;
}
// 每次刷新会重画卡片：记住哪些「没下成的」是展开的
const openFails = new Set();
$('#batches').addEventListener('toggle', e => {
  const id = e.target.dataset?.fid;
  if (id) e.target.open ? openFails.add(id) : openFails.delete(id);
}, true);
function renderBatches() {
  const html = (state.batches ?? []).map(batchCard).join('');
  if (html !== lastBatches) { $('#batches').innerHTML = html; lastBatches = html; }
}
$('#batch-add').addEventListener('submit', async e => {
  e.preventDefault();
  const input = $('#batch-input'), msg = $('#batch-msg');
  const text = input.value.trim();
  if (!text) { input.focus(); return; }
  const dest = document.querySelector('input[name="batch-dest"]:checked')?.value ?? 'disk';
  $('#batch-go').disabled = true;
  msg.hidden = true;
  const r = await api('/api/batches', { method: 'POST', body: JSON.stringify({ text, dest }) });
  $('#batch-go').disabled = false;
  if (!r.ok) { msg.textContent = r.error; msg.hidden = false; return; }
  input.value = '';
  const made = (r.batches ?? []).find(x => x.id === r.id);
  toast(made?.platform === 'douyin' ? '已加入，等 这台 Mac 的 Chrome 插件读列表（需开着抖音网页）' : '已开始，读到作品就会边读边下');
  refresh();
});
$('#batch-input').addEventListener('input', () => { $('#batch-msg').hidden = true; });
// 选存哪时下面说一句存到哪（建好后不能改）
const destHint = { disk: '存到外接硬盘的「作者主页/平台-作者名」文件夹，满了自动转存 Windows', phone: '下好后留给 iPhone App 自动存进相册' };
const showDest = () => { $('#batch-dest-hint').textContent = destHint[document.querySelector('input[name="batch-dest"]:checked')?.value ?? 'disk']; };
document.querySelectorAll('input[name="batch-dest"]').forEach(el => el.addEventListener('change', showDest));
showDest();
$('#batches').addEventListener('click', async e => {
  const btn = e.target.closest('[data-bact]');
  if (!btn) return;
  const id = btn.closest('[data-bid]').dataset.bid, act = btn.dataset.bact;
  if (act === 'del') {
    const going = btn.closest('[data-bid]').dataset.busy === '1';
    if (!await (going ? ask('删掉这条下载任务？', '已下好的视频会保留，还没下的不再继续下载', '删掉') : ask('删掉这条记录？', '只删记录，已下好的视频不会删', '删掉'))) return;
    await api(`/api/batches/${id}`, { method: 'DELETE' });
  } else {
    btn.disabled = true;
    const r = await api(`/api/batches/${id}/${act}`, { method: 'POST' });
    if (!r.ok) toast(r.error);
  }
  refresh();
});

// ---------- 抖音喜欢自动下载 ----------
// 不到 1 GB 按 MB 显示（12-05：13 条 43 MB 显示成了 0.0 GB）
const gb = n => (n < 1024 ** 3 ? mb(n) : (n / 1024 ** 3).toFixed(n >= 10 * 1024 ** 3 ? 0 : 1) + ' GB');
const dyState = { skipped: '超过 5 分钟没下', phone: '存手机', disk: '存硬盘', win: '存 Windows', pending: '排队', downloading: '下载中', moving: '搬运中', failed: '没下成' };
let lastDy = '';
function renderDouyinLikes() {
  const d = state.douyinLikes;
  if (!d) { $('#dylikes').innerHTML = ''; return; }
  const b = d.bytes ?? { phone: 0, disk: 0, win: 0 };
  const phonePct = Math.min(100, Math.round(b.phone / d.phoneQuota * 100));
  // 总进度：插件还在读时按抖音说的总数算；读完后按实际读到的算
  // （12-06：抖音说共 55305 条，列表只给 29090 条，其余多半删了或私密，进度一直卡在 52%）
  const listed = !!d.ext?.end;
  const all = listed ? d.total : Math.max(d.ext?.totalHint ?? 0, d.total);
  const handled = d.done + (d.skipped ?? 0) + (d.failed ?? 0);
  const allPct = all ? Math.min(100, handled / all * 100) : 0;
  const hidden = listed && d.ext.totalHint > d.total ? d.ext.totalHint - d.total : 0;
  const cur = Array.isArray(d.current) ? d.current : [];
  const n = x => Number(x).toLocaleString('zh-CN');
  const html = `
    <div class="l-row">
      <span class="badge p-douyin">${esc(d.name || '抖音')}</span>
      <span class="l-stat">共 <b>${n(all)}</b> 条${hidden ? `<span class="muted">（另有 ${n(hidden)} 条抖音不给，多半已删或私密）</span>` : ''} · 下好 <b>${n(d.done)}</b> · 排队 <b>${n(d.waiting)}</b>${d.failed ? ` · 没下成 <b>${n(d.failed)}</b>` : ''}${d.skipped ? ` · 超过 ${d.maxMinutes} 分钟没下 <b>${n(d.skipped)}</b>` : ''}</span>
      <span style="margin-left:auto"></span>
      ${d.enabled ? '<button class="btn small" data-dact="check">现在看</button><button class="btn small ghost" data-dact="off">暂停</button>' : '<button class="btn small primary" data-dact="on">打开</button>'}
    </div>
    ${all ? `<div class="dy-all"><div class="bar"><i style="width:${allPct.toFixed(2)}%"></i></div><span class="muted">${allPct < 10 && allPct > 0 ? allPct.toFixed(1) : Math.floor(allPct)}%</span></div>` : ''}
    <p class="l-stat">${d.ext ? `Chrome 插件已读到 ${n(d.ext.imported)} 条${d.ext.end ? '，读完了' : ''} · 上次 ${when(d.ext.last)}` : 'Chrome 插件还没交来过（只能看到最新 15 条）'}</p>
    <div class="dy-tiers">
      <div><span>手机</span><div class="bar"><i style="width:${phonePct}%"></i></div><span class="muted">${gb(b.phone)} / ${gb(d.phoneQuota)}${d.where?.phone ? ` · ${d.where.phone} 条` : ''}</span></div>
      <div><span>硬盘「${esc(d.diskName || '外接硬盘')}」</span><span class="muted">${gb(b.disk)}${d.where?.disk ? ` · ${d.where.disk} 条` : ''}</span></div>
      <div><span>Windows</span><span class="muted">${gb(b.win)}${d.where?.win ? ` · ${d.where.win} 条` : ''}</span></div>
    </div>
    <p class="l-stat">${cur.length ? `正在下 ${cur.length} 条：${cur.slice(0, 3).map(c => esc(c.title || c.id)).join('、')}${cur.length > 3 ? ' 等' : ''}` : d.enabled ? (d.nextCheck ? `下次看 ${new Date(d.nextCheck).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })}` : '') : '已暂停'}${d.lastCheck ? ` · 上次 ${when(d.lastCheck)}` : ''}</p>
    ${d.error ? `<p class="l-msg">${esc(d.error)}</p>` : ''}
    ${d.recent?.length ? `<details class="l-fail"><summary>最近下好的 ${d.recent.length} 条</summary><ul>${d.recent.map(r => `<li>${esc(r.title || r.id)}：${dyState[r.state] ?? r.state}${r.size ? `（${mb(r.size)}）` : ''}${r.error ? ` · ${esc(r.error)}` : ''}</li>`).join('')}</ul></details>` : ''}`;
  // 读完了、也都处理完了：折叠成一行（点开看详情，记住开没开）
  const fold = listed && !d.waiting && !cur.length;
  const out = fold ? `<details class="dy-fold"${localStorage.getItem('dyOpen') === '1' ? ' open' : ''}><summary><span class="badge p-douyin">${esc(d.name || '抖音')}</span> 全部处理完了 · 下好 <b>${n(d.done)}</b> 条${d.failed ? ` · 没下成 ${n(d.failed)}` : ''} · 新点的喜欢${d.enabled ? '照常自动下' : '已暂停自动下'}</summary>${html}</details>` : html;
  if (out !== lastDy) { $('#dylikes').innerHTML = out; lastDy = out; }
}
$('#dylikes').addEventListener('toggle', e => { if (e.target.classList?.contains('dy-fold')) localStorage.setItem('dyOpen', e.target.open ? '1' : '0'); }, true);
$('#dylikes').addEventListener('click', async e => {
  const btn = e.target.closest('[data-dact]');
  if (!btn) return;
  const act = btn.dataset.dact;
  btn.disabled = true;
  const r = act === 'check' ? await api('/api/douyin-likes/check', { method: 'POST' }) : await api('/api/douyin-likes/enable', { method: 'POST', body: JSON.stringify({ on: act === 'on' }) });
  if (!r.ok) toast(r.error);
  refresh();
});

// ---------- 小红书点赞清理（每个账号一张卡片） ----------
const likeStatus = { idle: '还没开始', listing: '正在读点赞列表…', running: '正在处理', resting: '歇一会儿再接着来（怕被小红书判异常）', done: '做完了', stopped: '停下了' };
const clock = t => new Date(t).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
const dayTime = t => `${new Date(t).toDateString() === new Date().toDateString() ? '今天' : '明天'} ${new Date(t).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })}`;
function likeCard(l) {
  const a = l.account ?? {};
  const busy = ['listing', 'running', 'resting'].includes(l.status);
  const done = (l.unliked ?? 0) + (l.failed ?? 0);
  const pct = l.total ? Math.round(done / l.total * 100) : 0;
  let line = likeStatus[l.status] ?? '';
  if (l.status === 'listing' && l.listed) line += `（已读到 ${l.listed} 条）`;
  if (busy && l.status !== 'listing') {
    const dl = l.downloadingTitle && l.waiting > l.downloaded ? `正在下载：${esc(l.downloadingTitle)}` : (l.waiting ? '下载都做完了' : '');
    let ul = l.current ? `正在取消点赞：${esc(l.current.title || l.current.id)}` : (l.nextAt && l.nextAt > Date.now() ? `下一条取消点赞在 ${clock(l.nextAt)}${l.status === 'resting' ? '（歇一会儿，怕被小红书判异常）' : ''}` : '');
    if (l.downloaded) ul += `${ul ? ' · ' : ''}已下好、等着取消的 ${l.downloaded} 条`;
    if (l.waitingTurn && !l.current) ul = `下好的先放着，等另一个账号取消完点赞再开始取消（两个号同时取消容易被小红书盯上）${l.downloaded ? ` · 已下好 ${l.downloaded} 条` : ''}`;
    line = [dl, ul].filter(Boolean).join('<br>');
  }
  if (l.queued) line = '排队中：等另一个账号下载完，自动开始';
  const auto = `<label class="l-auto"><input type="checkbox" data-lact="auto" ${l.auto !== false ? 'checked' : ''}> 每天自动看一眼有没有新点赞${l.auto !== false && l.nextAuto && !busy ? `<span class="muted">（下次 ${dayTime(l.nextAuto)}）</span>` : ''}</label>`;
  return `<div class="likes" data-acc="${esc(a.id)}">
    <div class="l-row">
      <span class="badge p-xhs">${esc(a.name || '小红书')}</span>
      <span class="l-stat">${l.total ? `共 <b>${l.total}</b> 条 · 已取消点赞 <b>${l.unliked}</b> · 没下成 <b>${l.failed}</b> · 还剩 <b>${l.waiting}</b>` : '还没开始'}</span>
      <span style="margin-left:auto"></span>
      ${busy || l.queued ? `<button class="btn small" data-lact="stop">${l.queued ? '不排了' : '停下'}</button>`
        : `<button class="btn small primary" data-lact="start">${l.total && l.waiting ? '接着来' : '开始'}</button>`}
      <button class="btn small ghost del icon" data-lact="remove" title="删掉这个账号" aria-label="删掉这个账号">${trash}</button>
    </div>
    ${l.total ? `<div class="bar"><i style="width:${pct}%"></i></div>` : ''}
    <p class="l-stat">${line}</p>
    ${l.message ? `<p class="l-msg${l.status === 'done' && !l.failed ? ' ok' : ''}">${esc(l.message)}</p>` : ''}
    ${auto}
    ${l.failures?.length ? `<details class="l-fail"><summary>没下成的 ${l.failed} 条（点赞保留着）</summary><ul>${l.failures.map(f => `<li>${esc(f.title || f.id)}：${esc(f.error || '')}</li>`).join('')}</ul></details>` : ''}
  </div>`;
}
let lastLikes = '';
function renderLikes() {
  const list = Array.isArray(state.likes) ? state.likes : [];
  const html = list.map(likeCard).join('') + `<button class="btn add-acc" data-lact="add">＋ 添加小红书账号（扫码登录）</button>
    <p class="muted l-path">下好的先另存在这台 Mac 的「~/Downloads/小红书点赞-账号名」，取消点赞后就删掉（网站下载记录里还有一份，App 会存进手机）。</p>`;
  if (html !== lastLikes) { $('#likes').innerHTML = html; lastLikes = html; }
}
$('#likes').addEventListener('click', async e => {
  const btn = e.target.closest('[data-lact]');
  if (!btn || btn.tagName === 'INPUT') return;
  const act = btn.dataset.lact;
  if (act === 'add') return xhsLogin();
  const id = btn.closest('[data-acc]').dataset.acc;
  const name = state.likes.find(l => l.account.id === id)?.account.name ?? '这个账号';
  if (act === 'start' && !await ask(`开始清理「${name}」的点赞？`, '会把点过赞的笔记一条条下下来，下好一条就取消那一条的点赞（取消后在小红书「点赞」里就看不到了）', '开始')) return;
  if (act === 'remove' && !await ask(`删掉账号「${name}」？`, '只是网站不再用这个号，不影响小红书上的账号；它的清理进度也不再显示', '删掉')) return;
  btn.disabled = true;
  const r = act === 'remove' ? await api(`/api/xhs-accounts/${id}`, { method: 'DELETE' }) : await api(`/api/likes/${id}/${act}`, { method: 'POST' });
  if (!r.ok) toast(r.error);
  else if (r.data?.queued) toast('排上了：等另一个账号下载完自动开始');
  refresh();
});
$('#likes').addEventListener('change', async e => {
  if (e.target.dataset.lact !== 'auto') return;
  const id = e.target.closest('[data-acc]').dataset.acc;
  const r = await api(`/api/likes/${id}/auto`, { method: 'POST', body: JSON.stringify({ on: e.target.checked }) });
  if (!r.ok) toast(r.error);
  refresh();
});

// 扫码登录小红书：服务器开一个看不见的浏览器打开小红书登录页，把二维码拿来给这里显示
async function xhsLogin() { return qrLogin('xhs'); }
// 扫码登录（小红书、抖音共用）：服务器开一个看不见的浏览器打开登录页，把二维码拿来给这里显示，码换了这里跟着换
async function qrLogin(kind) {
  const appName = { douyin: '抖音', weibo: '微博', xhs: '小红书' }[kind];
  const endpoint = { douyin: '/api/douyin-login', weibo: '/api/weibo-login', xhs: '/api/xhs-login' }[kind];
  const r = await api(endpoint, { method: 'POST' });
  if (!r.ok) return toast(r.error);
  const sid = r.data.id;
  const box = document.createElement('div');
  box.className = 'ask';
  box.innerHTML = `<div class="ask-scrim"></div><div class="ask-card qr-card">
    <p class="ask-title">用${appName} App 扫码登录</p>
    <div class="qr-box"><span class="muted">正在打开${appName}登录页…</span></div>
    <p class="ask-detail">${coarse ? `二维码在这台手机上的话：<b>长按二维码存到相册</b> → 打开${appName}「扫一扫」→「相册」选这张图 → 在手机上确认登录。` : `打开${appName} App →「扫一扫」扫上面的码 → 在手机上确认登录。`}</p>
    <p class="ask-detail muted">${{ douyin: '登录后存在设置的「抖音」一栏，用来读你公开的「喜欢」列表。', weibo: '登录后存在设置的「微博」一栏，用来翻完微博作者的整个主页。', xhs: '登录后这个号会用来读你的点赞、取消点赞。' }[kind]}二维码过期会自动换新的${kind === 'douyin' ? '（抖音大约 1 分钟换一次）' : ''}，4 分钟内没登上就算了，可以再点一次。</p>
    <div class="ask-btns"><button class="btn" data-a="no">取消</button></div></div>`;
  document.body.append(box);
  let closed = false;
  const close = () => { closed = true; box.remove(); };
  box.addEventListener('click', e => { if (e.target.closest('[data-a="no"]') || e.target.classList.contains('ask-scrim')) { api(`${endpoint}/${sid}`, { method: 'DELETE' }); close(); } });
  let shown = '';
  while (!closed) {
    const v = await api(`${endpoint}/${sid}`);
    if (closed) break;
    if (!v.ok) { box.querySelector('.qr-box').innerHTML = `<span class="err">${esc(v.error || '登录结束了')}</span>`; break; }
    const d = v.data;
    if (d.qr && d.qr !== shown) { shown = d.qr; box.querySelector('.qr-box').innerHTML = `<img src="${d.qr}" alt="${appName}登录二维码">`; }
    if (d.status === 'done') { close(); toast(kind === 'xhs' ? `登上了：${d.account?.name ?? ''}` : `${appName}登上了`); refresh(); if (kind !== 'xhs') renderSettings(true); break; }
    if (d.status === 'expired' || d.status === 'error') { box.querySelector('.qr-box').innerHTML = `<span class="err">${esc(d.error || '二维码过期了，关掉再点一次「添加」')}</span>`; break; }
    await new Promise(r => setTimeout(r, 2000));
  }
}

let lastHtml = '';
function render() {
  renderWatches();
  renderDouyinLikes();
  renderBatches();
  renderLikes();
  const html = state.jobs.map(card).join('');
  if (html !== lastHtml) { $('#list').innerHTML = html; lastHtml = html; }
  $('#empty').hidden = state.jobs.length > 0;
  // B 站没贴 Cookie 时提一句
  const bili = state.cookies?.bilibili;
  const hint = $('#hint');
  if (!bili?.set && state.jobs.some(j => j.platform === 'bilibili')) {
    hint.innerHTML = '<span>B 站未贴 Cookie，只能下 480P</span><button class="btn small" type="button" data-open-settings>去设置</button>';
    hint.hidden = false;
  } else hint.hidden = true;
  renderSettings();
}

document.addEventListener('click', e => { if (e.target.closest('[data-open-settings]')) openSettings('bilibili'); });

$('#list').addEventListener('click', async e => {
  const btn = e.target.closest('[data-act]');
  if (!btn || !btn.closest('.card')) return;
  const id = btn.closest('.card').dataset.id;
  const job = state.jobs.find(j => j.id === id);
  const act = btn.dataset.act;
  if (act === 'play') return play(job);
  if (act === 'save') return save(job);
  if (act === 'zip') {
    // 先问能不能打包，能才真下（不能的话说清原因）
    const r = await api(`/files/${id}/all?check=1`);
    if (!r.ok) return toast(r.error);
    location.href = `/files/${id}/all`;
    return;
  }
  if (act === 'retry') { await api(`/api/jobs/${id}/retry`, { method: 'POST' }); return refresh(); }
  if (act === 'del') {
    const running = !['done', 'failed'].includes(job.status);
    if (!running && !await ask('删掉这条记录和缓存视频？', '已存到相册的不受影响', '删掉')) return;
    saving.get(id)?.abort?.abort();
    saving.delete(id);
    await api(`/api/jobs/${id}`, { method: 'DELETE' });
    refresh();
  }
});

// 存到相册：先把整个文件传到手机，再调系统分享面板（选「存储视频」）。
// iOS 要求分享要在点按里直接调起，所以传完后要再点一下。
// 手机内存有限：同时只传一条、只留一条传好的文件；删除时中断传输（审查第 1 轮第 12 条）。
async function save(job) {
  const s = saving.get(job.id);
  if (s?.phase === 'ready' || s?.phase === 'shared') {
    try {
      await navigator.share({ files: s.files });
      s.phase = 'shared';
      render();
    } catch (error) { if (error.name !== 'AbortError') toast('没打开保存菜单，改用「下载文件」试试'); }
    return;
  }
  if (s) return;
  // 别的视频传好的文件先放掉
  for (const [id, other] of saving) {
    if (other.phase === 'loading') { toast('上一条还在传，传完再点'); return; }
    saving.delete(id);
  }
  const entry = { phase: 'loading', pct: 0, file: null, abort: new AbortController() };
  saving.set(job.id, entry);
  render();
  try {
    // 视频一个文件；图文每张图（和实况视频）各一个
    const parts = job.kind === 'images'
      ? job.files.map(f => ({ url: fileUrl(job, f), name: `${job.filename?.replace(/\.mp4$/, '') || job.id} ${String(f.index).padStart(2, '0')}${f.type === 'live' ? ' 实况' : ''}.${f.ext.split('.').pop()}`, type: mime[f.ext.split('.').pop()] ?? 'application/octet-stream' }))
      : [{ url: `/files/${job.id}`, name: job.filename, type: 'video/mp4' }];
    const total = job.size;
    let got = 0, last = 0;
    entry.files = [];
    for (const part of parts) {
      const r = await fetch(part.url, { signal: entry.abort.signal });
      if (!r.ok) throw new Error(r.status);
      const reader = r.body.getReader();
      const chunks = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        got += value.length;
        const pct = Math.min(99, Math.floor(got / total * 100));
        if (pct !== last) { last = pct; entry.pct = pct; render(); }
      }
      entry.files.push(new File(chunks, part.name, { type: part.type }));
    }
    if (saving.get(job.id) !== entry) return;
    entry.phase = 'ready';
    entry.abort = null;
    render();
    // 卡片不在屏幕里时，底部再提一句
    const box = document.querySelector(`[data-id="${job.id}"] .ready`)?.getBoundingClientRect();
    if (!box || box.top < 0 || box.bottom > innerHeight) toast(`传好了，点绿色按钮选「${job.kind === 'images' ? '存储' : '存储视频'}」`);
  } catch {
    if (saving.get(job.id) !== entry) return;
    saving.delete(job.id);
    render();
    toast('没传到手机，再试一次或改用「下载文件」');
  }
}

// 图文的单个文件按原来的序号取（第 3 张 → 3，第 3 张的实况 → 3-live）
const fileUrl = (job, f) => `/files/${job.id}/${f.index}${f.type === 'live' ? '-live' : ''}`;
const mime = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', heic: 'image/heic', avif: 'image/avif', mp4: 'video/mp4' };

// 图文：一张一张竖着排开看；实况照片放成可播放的小视频
function gallery(job) {
  const box = $('#gallery');
  box.querySelector('.g-list').innerHTML = job.files.map(f => f.type === 'live'
    ? `<video src="${fileUrl(job, f)}" controls playsinline loop muted></video>`
    : `<img src="${fileUrl(job, f)}" alt="第 ${f.index} 张" loading="lazy" data-ext="${esc(f.ext)}">`).join('');
  // 电脑上的 Chrome 显示不了 HEIC（苹果的照片格式）：给一句提示，下载后用系统自带的看图打开
  box.querySelectorAll('img').forEach(img => img.addEventListener('error', () => {
    const p = document.createElement('p');
    p.className = 'g-miss';
    p.textContent = img.dataset.ext === 'heic' ? `第 ${img.alt.match(/\d+/)?.[0] ?? ''} 张是 HEIC 格式（苹果照片格式），这个浏览器显示不了，下载后用 Mac 自带的「预览」或手机相册看` : '这张没显示出来';
    img.replaceWith(p);
  }, { once: true }));
  box.querySelector('.g-title').textContent = `${job.title ?? ''}（${job.meta?.count ?? ''} 张）`;
  box.hidden = false;
  box.querySelector('.g-body').scrollTop = 0;
}
$('#gallery').addEventListener('click', e => {
  if (!e.target.closest('[data-close]')) return;
  $('#gallery').hidden = true;
  $('#gallery .g-list').innerHTML = '';
});

function play(job) {
  if (job.kind === 'images') return gallery(job);
  const v = $('#player-video');
  v.src = `/files/${job.id}`;
  $('#player').hidden = false;
  v.play().catch(() => {});
}
$('#player').addEventListener('click', e => {
  if (!e.target.closest('[data-close]')) return;
  const v = $('#player-video');
  v.pause(); v.removeAttribute('src'); v.load();
  $('#player').hidden = true;
});

// 确认框：自己画，不用浏览器的 confirm()（App 里内嵌的网页弹不出 confirm，等于直接点了取消，12-05 本人点「接着来」没反应）
function ask(title, detail = '', okText = '好') {
  return new Promise(done => {
    const box = document.createElement('div');
    box.className = 'ask';
    box.innerHTML = `<div class="ask-scrim"></div><div class="ask-card" role="alertdialog" aria-modal="true">
      <p class="ask-title">${esc(title)}</p>${detail ? `<p class="ask-detail">${esc(detail)}</p>` : ''}
      <div class="ask-btns"><button class="btn" data-a="no">取消</button><button class="btn primary" data-a="yes">${esc(okText)}</button></div></div>`;
    const close = yes => { box.remove(); document.removeEventListener('keydown', key); done(yes); };
    const key = e => { if (e.key === 'Escape') close(false); if (e.key === 'Enter') close(true); };
    box.addEventListener('click', e => { const a = e.target.closest('[data-a]')?.dataset.a; if (a) close(a === 'yes'); else if (e.target.classList.contains('ask-scrim')) close(false); });
    document.addEventListener('keydown', key);
    document.body.append(box);
    box.querySelector('[data-a="yes"]').focus();
  });
}

let toastTimer;
function toast(text) {
  const t = $('#toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 3500);
}

// ---------- 设置 ----------
const cookieMeta = {
  bilibili: { name: 'B站', off: '未贴（仅 480P）' },
  douyin: { name: '抖音', off: '未贴（一般不用）' },
  xhs: { name: '小红书', off: '未贴（一般不用）' },
  weibo: { name: '微博', off: '未登录（下载整个主页要用）' },
  // 12-06：X 没有扫码登录，贴小号的 auth_token 和 ct0（X 打开 F12 → Application → Cookies → https://x.com）
  x: { name: 'X', off: '未贴（读 X 作者主页要用，用小号的 auth_token 和 ct0）' },
};
const opened = new Set();   // 展开了输入框的平台
function openSettings(focus) {
  opened.clear();
  if (typeof focus === 'string') opened.add(focus);
  $('#settings').hidden = false;
  const a = state.account?.account;
  $('#a-user').value = a?.username ?? '';
  $('#a-cur').value = ''; $('#a-pass').value = '';
  $('#acct-msg').textContent = '';
  renderSettings(true);
  if (typeof focus === 'string') $(`[data-ck="${focus}"] textarea`)?.focus();
}
$('#open-settings').addEventListener('click', () => openSettings());
$('#settings').addEventListener('click', e => { if (e.target.closest('[data-close]')) $('#settings').hidden = true; });
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  $('#settings').hidden = true;
  if (!$('#player').hidden) $('#player [data-close]').click();
  if (!$('#gallery').hidden) $('#gallery [data-close]').click();
});

let cookieHtml = '';
function renderSettings(force = false) {
  if ($('#settings').hidden && !force) return;
  const html = Object.entries(cookieMeta).map(([id, m]) => {
    const c = state.cookies?.[id] ?? {};
    let text = m.off, cls = id === 'bilibili' ? 'off-bad' : '';
    if (c.set) {
      text = c.check?.text ?? `已贴（${when(new Date(c.updatedAt).getTime())}）`;
      cls = c.check?.ok === false ? 'off-bad' : 'on';
    }
    // 默认只展开没贴的 B 站；别的点「粘贴 / 更换」再展开
    const open = opened.has(id) || (id === 'bilibili' && !c.set);
    const editor = open ? `<textarea placeholder="粘贴从电脑浏览器复制的 Cookie" spellcheck="false" autocomplete="off" autocapitalize="off"></textarea>
      <div class="ck-row"><button class="btn small primary" data-ck-act="save">保存</button>${c.set ? '<button class="btn small ghost danger" data-ck-act="clear">清除</button>' : ''}<span class="muted ck-msg"></span></div>`
      : `<div class="ck-row">${['douyin', 'weibo'].includes(id) ? '<button class="btn small primary" data-ck-act="qr">扫码登录</button>' : ''}<button class="btn small" data-ck-act="open">${c.set ? '更换' : '粘贴'}</button>${c.set ? '<button class="btn small ghost danger" data-ck-act="clear">清除</button>' : ''}</div>`;
    return `<div class="ck" data-ck="${id}">
      <div class="ck-head"><span class="badge p-${id}">${m.name}</span><span class="ck-state ${cls}">${esc(text)}</span></div>
      ${editor}
    </div>`;
  }).join('');
  if (html === cookieHtml && !force) return;
  // 正在输入时不重画
  if (!force && $('#cookie-list').contains(document.activeElement)) return;
  cookieHtml = html;
  $('#cookie-list').innerHTML = html;
  const a = state.account?.account;
  $('#acct-now').textContent = a?.username ? `现在的用户名：${a.username}` : '还没设账号，设好后就能用用户名和密码登录。';
  $('#a-cur-wrap').hidden = !a?.username;
  $('#app-sec').hidden = !state.app;
  if (inApp) {
    $('#app-sec').querySelector('.s-intro').textContent = `你正在用 App（第 ${window.__videoGrabApp.build} 版）。有新版本时，页面底部会出现「更新」。`;
    $('#app-sec').querySelector('.howto-steps').hidden = true;
    // 只在 Wi-Fi 下自动存相册（用流量时先不存）；和 Mac 在同一个 Wi-Fi 时 App 会直接从 Mac 取
    if (!$('#app-wifi')) {
      const row = document.createElement('label');
      row.className = 'check-row';
      row.innerHTML = '<input id="app-wifi" type="checkbox"> 只在 Wi-Fi 下自动存相册（用流量时先不存，省流量）';
      $('#app-sec').append(row);
      const tip = document.createElement('p');
      tip.className = 'muted s-intro';
      tip.textContent = '和 Mac 连在同一个 Wi-Fi 时，App 会直接从 Mac 取文件，不绕家里的 NAS，快很多。';
      $('#app-sec').append(tip);
      $('#app-wifi').addEventListener('change', e => window.webkit?.messageHandlers?.videoGrab?.postMessage({ action: 'wifiOnly', on: e.target.checked }));
    }
    $('#app-wifi').checked = window.__videoGrabApp.wifiOnly !== false;
  }
  if (state.app) $('#app-meta').textContent = `${mb(state.app.size)} · ${when(state.app.updated)} 更新`;
  $('#a-pass-label').textContent = a?.username ? '新密码' : '密码';
  $('#a-pass').placeholder = a?.username ? '不改密码就留空（至少 8 位）' : '至少 8 位';
}
$('#cookie-list').addEventListener('click', async e => {
  const btn = e.target.closest('[data-ck-act]');
  if (!btn) return;
  const box = btn.closest('[data-ck]'), id = box.dataset.ck, msg = box.querySelector('.ck-msg');
  if (btn.dataset.ckAct === 'qr') { $('#settings').hidden = true; return qrLogin(id); }
  if (btn.dataset.ckAct === 'open') { opened.add(id); renderSettings(true); box.parentNode.querySelector(`[data-ck="${id}"] textarea`)?.focus(); return; }
  if (btn.dataset.ckAct === 'clear') {
    if (!await ask(`清除${cookieMeta[id].name}的 Cookie？`, '', '清除')) return;
    const r = await api(`/api/cookies/${id}`, { method: 'DELETE' });
    if (r.ok) { state.cookies = r.data.cookies; renderSettings(true); }
    return;
  }
  const value = box.querySelector('textarea').value.trim();
  if (!value) { msg.textContent = '先把 Cookie 贴进框里'; return; }
  btn.disabled = true;
  msg.textContent = id === 'bilibili' ? '正在验证登录…' : '';
  const r = await api(`/api/cookies/${id}`, { method: 'PUT', body: JSON.stringify({ value }) });
  btn.disabled = false;
  if (!r.ok) { msg.textContent = r.error; return; }
  state.cookies = r.data.cookies;
  opened.delete(id);
  renderSettings(true);
  toast(`${cookieMeta[id].name}的 Cookie 存好了`);
});

$('#acct-form').addEventListener('submit', async e => {
  e.preventDefault();
  const has = !!state.account?.account?.username;
  if ($('#a-pass').value !== $('#a-pass2').value) { $('#acct-msg').textContent = '两次输的密码不一样'; return; }
  const body = { username: $('#a-user').value, password: $('#a-pass').value };
  if (has) body.currentPassword = $('#a-cur').value;
  const r = await api('/api/account', { method: 'POST', body: JSON.stringify(body) });
  $('#acct-msg').textContent = r.ok ? '存好了' : r.error;
  if (r.ok) { state.account = r.data; $('#a-cur').value = ''; $('#a-pass').value = ''; $('#a-pass2').value = ''; renderSettings(true); }
});
$('#a-show').addEventListener('change', e => {
  for (const id of ['#a-cur', '#a-pass', '#a-pass2']) $(id).type = e.target.checked ? 'text' : 'password';
});
$('#logout').addEventListener('click', async () => {
  for (const id of [...saving.keys()]) dropSaving(id);
  await api('/api/logout', { method: 'POST' });
  $('#settings').hidden = true;
  showLogin();
});

start();
