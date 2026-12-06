// 跑在抖音网页里（和页面同一个环境）：一页页读自己的「喜欢」，交给本机的视频下载站去下。
// 做法：页面自己打开「喜欢」时会请求 /aweme/v1/web/aweme/favorite/，这里记下那个地址（只看浏览器的请求记录，
// 不改页面的任何东西），然后换翻页位置、用页面自己的 fetch 再请求（签名由抖音页面自己加，这里不碰）。
// 不绕验证：抖音要验证或不给内容时就停下，提示本人在页面里处理完再点开始。
(() => {
  if (window.__vgLikes) return;
  window.__vgLikes = true;

  const KEY = 'vg-douyin-likes';
  const FAV = '/aweme/v1/web/aweme/favorite/';
  const PROFILE = '/aweme/v1/web/user/profile/self/';
  const st = Object.assign({ cursor: 0, pages: 0, sent: 0, added: 0, running: false, template: null, profile: null, secUid: null, total: null, end: false }, (() => {
    try { return JSON.parse(localStorage.getItem(KEY)) ?? {}; } catch { return {}; }
  })());
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(st)); } catch {} };
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  let note = '';
  let looping = false;

  // ---------- 记下页面请求「喜欢」的地址 ----------
  const unsigned = href => {
    const u = new URL(href, location.href);
    for (const k of ['a_bogus', 'X-Bogus', 'x-bogus']) u.searchParams.delete(k);
    return u;
  };
  const watch = href => {
    let u;
    try { u = new URL(href, location.href); } catch { return; }
    if (u.origin !== location.origin) return;
    if (u.pathname === FAV && !st.template && !looping) {
      const t = unsigned(href);
      t.searchParams.set('max_cursor', '0');
      st.template = t.href;
      st.secUid = t.searchParams.get('sec_user_id');
      save();
      render();
    }
    if (u.pathname === PROFILE && !st.profile) { st.profile = unsigned(href).href; save(); }
  };
  try {
    new PerformanceObserver(list => { for (const e of list.getEntries()) watch(e.name); }).observe({ type: 'resource', buffered: true });
  } catch {}

  // ---------- 自己拼请求参数（照抖珍藏的格式：设备信息 + webid，签名仍由抖音页面自己加） ----------
  const cookie = name => { try { return Object.fromEntries(document.cookie.split('; ').map(p => [p.slice(0, p.indexOf('=')), p.slice(p.indexOf('=') + 1)]))[name]; } catch { return undefined; } };
  function webid() {
    let id = window.ssrData?.webId || window.SSR_RENDER_DATA?.app?.odin?.user_unique_id;
    if (!id) { try { id = JSON.parse(decodeURIComponent(document.getElementById('RENDER_DATA')?.innerText || '{}'))?.app?.odin?.user_unique_id; } catch {} }
    if (!id) { try { id = JSON.parse(localStorage.getItem('SysInfo') || '{}')?.webid; } catch {} }
    return id || '';
  }
  function base() {
    const ua = navigator.userAgent;
    const ver = ua.match(/Chrome\/(\S+)/)?.[1] ?? '';
    const mac = /Mac OS X/.test(ua);
    const osVer = mac ? (ua.match(/Mac OS X (\d+[_.]\d+(?:[_.]\d+)?)/)?.[1] ?? '10.15.7').replace(/_/g, '.') : '10';
    // 这几个要排在前面（抖音的顺序）
    return [
      ['screen_width', screen.width], ['browser_language', navigator.language], ['cookie_enabled', navigator.cookieEnabled],
      ['screen_height', screen.height], ['browser_version', ver], ['device_platform', 'webapp'], ['browser_name', ua.includes('Edg') ? 'Edge' : 'Chrome'],
      ['aid', '6383'], ['channel', 'channel_pc_web'], ['version_code', '170400'], ['version_name', '17.4.0'], ['update_version_code', '170400'],
      ['browser_platform', navigator.platform], ['browser_online', navigator.onLine], ['engine_name', 'Blink'], ['engine_version', ver],
      ['os_name', mac ? 'Mac OS' : 'Windows'], ['os_version', osVer], ['cpu_core_num', navigator.hardwareConcurrency], ['device_memory', navigator.deviceMemory || ''],
      ['platform', 'PC'], ['downlink', navigator.connection?.downlink || ''], ['effective_type', navigator.connection?.effectiveType || ''],
      ['round_trip_time', navigator.connection?.rtt ?? ''], ['pc_client_type', 1], ['webid', webid()], ['uifid', cookie('UIFID') || cookie('UIFID_TEMP') || ''],
      ['pc_libra_divert', mac ? 'Mac' : 'Windows'], ['support_h265', +(cookie('hevc_supported') === 'true')], ['support_dash', +(cookie('is_dash_user') === '1')],
    ];
  }
  function build(path, extra) {
    const u = new URL(path, 'https://www.douyin.com');
    for (const [k, v] of [...base(), ...extra]) u.searchParams.set(k, String(v));
    return u.href;
  }
  const likesUrl = cursor => build(FAV, [['sec_user_id', st.secUid ?? ''], ['max_cursor', cursor], ['min_cursor', 0], ['publish_video_strategy_type', 2], ['whale_cut_token', ''], ['cut_version', 1], ['count', 18]]);

  // 请求一次，记下抖音回了什么（诊断用：只记状态和长度）
  let diag = [];
  async function tryFetch(label, url, xhr = false) {
    if (!xhr) {
      try {
        const r = await window.fetch(url, { credentials: 'include' });
        const text = await r.text();
        diag.push(`${label}: ${r.status} ${r.headers.get('content-type') ?? '-'} ${text.length}字`);
        return text ? JSON.parse(text) : null;
      } catch (e) { diag.push(`${label}: 出错 ${e?.message ?? e}`); return null; }
    }
    return new Promise(done => {
      const x = new XMLHttpRequest();
      x.open('GET', url);
      x.withCredentials = true;
      x.onload = () => { diag.push(`${label}: ${x.status} ${x.responseText.length}字`); try { done(x.responseText ? JSON.parse(x.responseText) : null); } catch { done(null); } };
      x.onerror = () => { diag.push(`${label}: XHR 出错`); done(null); };
      x.send();
    });
  }
  let way = st.way ?? null; // 哪种请求方式管用，记住下次直接用
  const good = j => j && typeof j === 'object' && 'status_code' in j;
  async function getPage(cursor) {
    diag = [];
    const tpl = () => { if (!st.template) return null; const u = new URL(st.template); u.searchParams.set('max_cursor', String(cursor)); return u.href; };
    const ways = {
      built: () => st.secUid ? tryFetch('自己拼+fetch', likesUrl(cursor)) : null,
      builtXhr: () => st.secUid ? tryFetch('自己拼+XHR', likesUrl(cursor), true) : null,
      tpl: () => tpl() && tryFetch('页面地址+fetch', tpl()),
      tplXhr: () => tpl() && tryFetch('页面地址+XHR', tpl(), true),
    };
    const order = way ? [way, ...Object.keys(ways).filter(k => k !== way)] : Object.keys(ways);
    for (const k of order) {
      const j = await ways[k]();
      if (good(j)) { if (way !== k) { way = k; st.way = k; save(); } return j; }
    }
    return null;
  }
  async function ensureSelf() {
    if (st.secUid && st.total) return;
    let p = st.profile ? await tryFetch('个人页', st.profile) : null;
    if (!p?.user) p = await tryFetch('个人页(自己拼)', build(PROFILE, [['publish_video_strategy_type', 2], ['personal_center_strategy', 1]]));
    if (p?.user?.sec_uid) st.secUid = p.user.sec_uid;
    if (p?.user?.favoriting_count > 0) st.total = p.user.favoriting_count;
    save();
  }

  // ---------- 交给网站（经 bridge.js → bg.js → 127.0.0.1:8290） ----------
  const waiters = new Map();
  window.addEventListener('message', e => {
    if (e.source !== window || e.data?.vg !== 'from-ext') return;
    waiters.get(e.data.id)?.(e.data.reply);
    waiters.delete(e.data.id);
  });
  function post(path, body) {
    const id = Math.random().toString(36).slice(2);
    return new Promise(done => {
      const timer = setTimeout(() => { waiters.delete(id); done({ ok: false, error: '网站一分钟没回话' }); }, 60_000);
      waiters.set(id, reply => { clearTimeout(timer); done(reply ?? { ok: false, error: '插件没回话' }); });
      window.postMessage({ vg: 'to-ext', id, path, body }, location.origin);
    });
  }
  const send = (items, extra = {}) => post('likes', { secUid: st.secUid, items, ...extra });

  // 只交下载要用的字段，免得一页太大
  const urls = x => (x?.url_list ?? []).slice(0, 4);
  const rate = r => ({ bit_rate: r.bit_rate, is_h265: r.is_h265, play_addr: r.play_addr && { url_list: urls(r.play_addr), width: r.play_addr.width, height: r.play_addr.height } });
  const videoOf = v => v && { duration: v.duration, bit_rate: (v.bit_rate ?? []).map(rate), play_addr: v.play_addr && { url_list: urls(v.play_addr) }, cover: v.cover && { url_list: urls(v.cover) } };
  const trim = a => ({
    aweme_id: a.aweme_id, desc: a.desc, item_title: a.item_title, author: { nickname: a.author?.nickname }, duration: a.duration,
    video: videoOf(a.video),
    images: a.images?.length ? a.images.map(im => ({ url_list: urls(im), video: videoOf(im.video) })) : null,
  });

  // ---------- 主循环 ----------
  function halt(text) { st.running = false; note = text; save(); render(); }

  async function loop() {
    if (looping) return;
    looping = true;
    try {
      await ensureSelf();
      while (st.running) {
        if (!st.secUid && !st.template) return halt('先打开自己主页的「喜欢」，等列表出来再点开始');
        note = `正在读第 ${st.pages + 1} 页…`;
        render();
        const j = await getPage(st.cursor);
        if (!st.running) return;
        if (!j) {
          st.template = null; // 下次打开「喜欢」时重新记地址
          // 把每种请求方式抖音回了什么交给网站记下来（只有状态和长度），方便查原因
          await send([], { debug: diag.join(' | ').slice(0, 1500) });
          return halt('抖音没给内容（可能要验证或暂时限流）。刷新这一页、有验证就做完，再点开始');
        }
        if (j.status_code !== 0) return halt(`抖音回了错误：${j.status_msg || j.status_code}。过一会儿再点开始`);
        const list = (j.aweme_list ?? []).filter(a => a?.aweme_id);
        const more = !!j.has_more;
        const r = await send(list.map(trim), { end: !more, totalHint: st.total ?? undefined });
        if (!r.ok) return halt(r.error || '网站没收下');
        st.pages++;
        st.sent += list.length;
        st.added += r.added ?? 0;
        if (!more) { st.end = true; st.cursor = 0; return halt(`读完了：一共交给网站 ${st.sent.toLocaleString()} 条`); }
        if (j.max_cursor === undefined || String(j.max_cursor) === String(st.cursor)) return halt('抖音的翻页位置没往下走，先停下');
        st.cursor = j.max_cursor;
        save();
        // 网站那边排得太多就先等：读太早，视频地址会过期
        let waiting = r.waiting ?? 0;
        while (st.running && waiting > (r.stopAbove ?? 200)) {
          note = `网站那边排着 ${waiting} 条，等它下一些再接着读`;
          render();
          await sleep(30_000);
          const q = await send([]);
          if (!q.ok) return halt(q.error || '网站没回话');
          waiting = q.waiting ?? 0;
        }
        // 慢慢翻：每页隔 3～6 秒，每 100 页歇 1～2 分钟
        await sleep(3000 + Math.random() * 3000);
        if (st.pages % 100 === 0) { note = '歇一会儿再接着读（怕被抖音判异常）'; render(); await sleep(60_000 + Math.random() * 60_000); }
      }
    } finally {
      looping = false;
      render();
    }
  }

  // ---------- 整个主页下载：抖音作者的全部作品（本人 12-06） ----------
  // 网站上建了抖音主页的任务后，这里每 30 秒问一次有没有活；有就一页页读那个作者的作品交回去。
  // 只要 Chrome 里开着任意一个抖音页面就行。和读「喜欢」不同时进行。
  const POST = '/aweme/v1/web/aweme/post/';
  let authorBusy = false, authorNote = '';
  const postsUrl = (sec, cursor) => build(POST, [['sec_user_id', sec], ['max_cursor', cursor], ['locate_query', 'false'], ['show_live_replay_strategy', 1], ['need_time_list', cursor ? 0 : 1], ['time_list_query', 0], ['whale_cut_token', ''], ['cut_version', 1], ['count', 18], ['publish_video_strategy_type', 2], ['version_code', '290100'], ['version_name', '29.1.0']]);
  async function authorTick() {
    if (authorBusy || looping) return;
    authorBusy = true;
    try {
      const r = await post('batches', { poll: true, items: [] });
      const t = r.ok ? r.task : null;
      if (!t) return;
      let cursor = t.cursor || 0, pages = 0, name = null;
      for (;;) {
        if (looping) return; // 本人点了读「喜欢」：让给它
        authorNote = `正在读作者主页${name ? '「' + name + '」' : ''}第 ${pages + 1} 页…`;
        render();
        diag = [];
        let j = await tryFetch('作者作品', postsUrl(t.secUid, cursor));
        if (!good(j)) j = await tryFetch('作者作品+XHR', postsUrl(t.secUid, cursor), true);
        if (!good(j)) { await post('batches', { batchId: t.batchId, items: [], error: '抖音没给作者作品（可能要验证或暂时限流）。刷新抖音页面、有验证就做完，再在网站上点「重试读取」 · ' + diag.join(' | ') }); return; }
        if (j.status_code !== 0) { await post('batches', { batchId: t.batchId, items: [], error: `抖音回了错误：${j.status_msg || j.status_code}` }); return; }
        const list = (j.aweme_list ?? []).filter(a => a?.aweme_id);
        name ??= list[0]?.author?.nickname ?? null;
        const more = !!j.has_more;
        const next = j.max_cursor;
        const r2 = await post('batches', { batchId: t.batchId, name, items: list.map(trim), cursor: next, end: !more });
        if (!r2.ok || r2.gone || r2.paused || !more) return;
        if (next === undefined || String(next) === String(cursor)) { await post('batches', { batchId: t.batchId, items: [], error: '抖音的翻页位置没往下走，先停下' }); return; }
        cursor = next;
        pages++;
        // 网站那边排得太多就先等：读太早，视频地址会过期
        let waiting = r2.waiting ?? 0;
        while (waiting > (r2.stopAbove ?? 150)) {
          authorNote = `作者主页：网站那边排着 ${waiting} 条，等它下一些再读`;
          render();
          await sleep(30_000);
          const q = await post('batches', { batchId: t.batchId, items: [] });
          if (!q.ok || q.gone || q.paused) return;
          waiting = q.waiting ?? 0;
        }
        await sleep(3000 + Math.random() * 3000);
      }
    } finally {
      authorBusy = false;
      authorNote = '';
      render();
    }
  }
  setInterval(authorTick, 30_000);
  setTimeout(authorTick, 8_000);

  // ---------- 右下角的小面板 ----------
  let box = null;
  function render() {
    if (!document.body) return;
    const show = location.pathname.startsWith('/user/self') || st.running || !!authorNote;
    if (!show) { if (box) box.host.style.display = 'none'; return; }
    if (!box) {
      const host = document.createElement('div');
      host.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647';
      const root = host.attachShadow({ mode: 'open' });
      root.innerHTML = `<style>
        .p{width:280px;font:13px/1.5 -apple-system,"PingFang SC",sans-serif;color:#eef;background:#151a2b;border:1px solid #2f3a5c;border-radius:12px;padding:12px 14px;box-shadow:0 8px 24px #0006}
        .t{font-weight:600;font-size:14px;margin-bottom:6px;color:#9fc4ff}
        .n{color:#b8c0d8;margin:4px 0}
        .row{display:flex;gap:8px;margin-top:8px}
        button{flex:1;border:0;border-radius:8px;padding:7px 0;font:inherit;cursor:pointer;background:#2f6bff;color:#fff}
        button.g{background:#2a3150;color:#cfd6ea}
        button:disabled{opacity:.5;cursor:default}
      </style><div class="p"><div class="t">抖音喜欢 → 下载站</div><div class="s"></div><div class="n"></div><div class="row"><button class="go"></button><button class="g re">从头再读</button></div></div>`;
      root.querySelector('.go').addEventListener('click', () => {
        if (st.running) { halt('暂停了，点开始接着读'); return; }
        if (!st.template && !st.secUid && !location.pathname.startsWith('/user/self')) { location.href = '/user/self?showTab=like'; return; }
        if (st.end) { st.end = false; st.cursor = 0; }
        st.running = true; note = ''; save(); loop();
      });
      root.querySelector('.re').addEventListener('click', () => {
        if (st.running) return;
        Object.assign(st, { cursor: 0, pages: 0, sent: 0, added: 0, end: false });
        note = '从最新的一条重新读（已经交过的网站会跳过）';
        save(); render();
      });
      document.body.appendChild(host);
      box = { host, root };
    }
    box.host.style.display = '';
    const $ = s => box.root.querySelector(s);
    const total = st.total ? ` / 共 ${st.total.toLocaleString()} 条` : '';
    $('.s').textContent = `已读 ${st.pages.toLocaleString()} 页，交给网站 ${st.sent.toLocaleString()} 条${total}`;
    $('.n').textContent = (!st.running && authorNote) || note || (st.template || st.secUid ? (st.end ? '上次已经读完了' : st.cursor ? '上次读到一半，点开始接着读' : '准备好了，点开始') : '先打开自己主页的「喜欢」，等列表出来');
    const ready = st.template || st.secUid || location.pathname.startsWith('/user/self');
    $('.go').textContent = st.running ? '暂停' : ready ? (st.cursor ? '接着读' : '开始') : '去「喜欢」';
    $('.re').disabled = st.running;
  }

  setInterval(render, 2000);
  document.addEventListener('DOMContentLoaded', () => {
    render();
    // 上次在跑的（刷新了页面）：等页面稳下来接着跑
    if (st.running) setTimeout(loop, 5000);
  });
})();
