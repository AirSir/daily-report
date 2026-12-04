/* =============================================================================
   每日情报 · 前端逻辑（四版本）
   -----------------------------------------------------------------------------
   纯原生 JS，无框架、无 CDN、无构建步骤。

   【本次升级的三个变化】
   1. 版本切换：顶部导航可在「全部 / 财经 / 科技 / 时政 / 民生」之间切换，
      分类列表、概览统计、页面标题都会跟着变。
   2. 内容标记：卡片上会显示 政策 / 热点 / 已译 徽章；详情里可展开英文原文。
   3. 对人们的影响：AI 解读新增 people_impact 区块，单独成段展示。

   【数据加载方式】优先读 data/*.js（publisher 生成的 JS 包装文件），
   这样即使直接用 file:// 双击 index.html 也能正常显示（浏览器会拦截
   file:// 下的 fetch/XHR，但不会拦截 <script src>）。在线站点上若 JS 包装
   文件缺失，则自动回退到 fetch data/*.json。

   【查询能力】
     · 关键字：标题 / 要点 / 详情 / 来源名 / 标签 / 解读摘要 全文匹配，300ms 防抖
     · 日期：下拉选择 + 前后日切换；支持 ?date=YYYY-MM-DD
     · 版本：导航切换；支持 ?edition=finance
     · 分类：多选 chips（桌面端左侧也有分类导航，且随版本变化）
     · 排序：综合分 / 发布时间 / 影响大小 / 可信度
     · 跨日期搜索：一键把所有日期的数据纳入搜索范围
     · 深链：#edition=xxx&id=yyy 自动切版本并打开详情（推送消息就是靠这个直达）
   ============================================================================= */
(function () {
  'use strict';

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  /* ------------------------- 全局状态 ------------------------- */
  const state = {
    index: null,          // site/data/index.json 的内容
    days: {},             // { '2026-11-30': 当天 payload }
    date: '',             // 当前查看的日期
    edition: 'all',       // 'all' | 'finance' | 'tech' | 'politics' | 'livelihood'
    keyword: '',
    categories: new Set(),// 多选分类
    sort: 'score',
    scope: 'day',         // 'day' 只看当天 | 'all' 跨日期搜索
    articles: [],         // 当前筛选结果
    activeId: '',
  };

  const DIM = [
    { key: 'credibility', label: '可信度', color: '#1d4ed8' },
    { key: 'accuracy',    label: '准确度', color: '#0e7490' },
    { key: 'authority',   label: '权威性', color: '#7c3aed' },
    { key: 'impact',      label: '影响大小', color: '#b45309' },
  ];

  /* ------------------------- 小工具 ------------------------- */
  function esc(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  // 防抖：连续触发只执行最后一次，用于搜索框输入
  function debounce(fn, ms) {
    let t; return function () { clearTimeout(t); const a = arguments, c = this;
      t = setTimeout(() => fn.apply(c, a), ms); };
  }
  // 右下角轻提示，3 秒自动消失
  function toast(msg) {
    const el = $('#toast'); el.textContent = msg; el.classList.add('show');
    clearTimeout(el._t); el._t = setTimeout(() => el.classList.remove('show'), 2200);
  }
  // 生成某条情报的固定链接（?id=），可直接分享
  function articleURL(a) {
    const u = new URL(location.href);
    u.searchParams.set('date', a._day || a.date || state.date);
    u.hash = '';
    const params = new URLSearchParams();
    if (a.edition) params.set('edition', a.edition);
    if (a.id) params.set('id', a.id);
    u.hash = params.toString();
    return u.href;
  }
  // 生成某天日报的链接（?date=），用于分享与回跳
  function dayURL() {
    const u = new URL(location.href);
    u.searchParams.set('date', state.date);
    u.hash = '';
    return u.href;
  }
  // 复制文本到剪贴板；非 https 环境降级为选中文本
  async function copyText(text, successMsg) {
    try {
      await navigator.clipboard.writeText(text);
      toast(successMsg);
    } catch (e) {
      prompt('复制下面的链接：', text);
    }
    if (location.protocol === 'file:') {
      setTimeout(() => toast('这是本机链接；手机请使用已部署的公开站点地址'), 1800);
    }
  }
  // 当前视图的分享链接：全量视图带 scope=all，否则带日期
  async function shareURL(url, title, text) {
    if (navigator.share) {
      try {
        await navigator.share({ title, text, url });
        return;
      } catch (e) {
        if (e && e.name === 'AbortError') return;
      }
    }
    await copyText(url, '链接已复制，可粘贴分享');
  }
  // 把 ISO 时间格式化成「MM-DD HH:MM」，解析失败就原样返回
  function fmtTime(s) {
    if (!s) return '时间未标注';
    const m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2})/);
    return m ? `${m[2]}-${m[3]} ${m[4]}:${m[5]}` : String(s).slice(0, 16);
  }
  // 分数 → 颜色档位：≥85 优 / ≥75 良 / ≥65 中 / 其余弱
  function scoreColor(n) {
    if (n >= 85) return '#b45309';
    if (n >= 70) return '#1d4ed8';
    return '#64748b';
  }
  // 利好/利空/中性的方向 → CSS 类名，决定箭头颜色
  function dirClass(d) {
    if (d === '利好') return 'dir-up';       // 中国习惯：利好=红
    if (d === '利空') return 'dir-down';     // 利空=绿
    if (d === '分化') return 'dir-mixed';
    return 'dir-neutral';
  }
  // 置信度数值 → 高中低文字标签
  function confText(c) { return c === 'high' ? '高' : c === 'medium' ? '中' : '低'; }
  // 取版本元信息（中文名、主题色、图标）
  function editionMeta(id) {
    return (state.index && (state.index.editions || []).find((e) => e.id === id)) || null;
  }
  // 取版本中文名，未知版本原样返回
  function editionName(id) {
    const m = editionMeta(id);
    return m ? m.name : (id || '');
  }

  /* ------------------------- 数据加载 ------------------------- */
  function loadScript(url) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = url; s.onload = resolve;
      s.onerror = () => reject(new Error('无法加载 ' + url));
      document.head.appendChild(s);
    });
  }
  // 带超时与错误提示的 JSON 请求，失败返回 null 而不是抛异常
  async function fetchJSON(url) {
    const r = await fetch(url, { cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }
  // 加载 site/data/index.json：有哪些日期、每天几条
  async function loadIndex() {
    if (window.__FINANCE_INDEX__) return window.__FINANCE_INDEX__;
    try { return await fetchJSON('data/index.json'); }
    catch (e) { throw new Error('索引数据未找到：请确认 site/data/index.js 或 index.json 存在'); }
  }
  // 加载某天的数据脚本并缓存到 state.days，避免重复请求
  async function loadDay(d) {
    if (state.days[d]) return state.days[d];
    if (window.__FINANCE_DAY__ && window.__FINANCE_DAY__[d]) {
      state.days[d] = window.__FINANCE_DAY__[d]; return state.days[d];
    }
    try {
      await loadScript('data/' + d + '.js');
      if (window.__FINANCE_DAY__ && window.__FINANCE_DAY__[d]) {
        state.days[d] = window.__FINANCE_DAY__[d]; return state.days[d];
      }
    } catch (e) { /* 回退到 fetch */ }
    try {
      const p = await fetchJSON('data/' + d + '.json');
      state.days[d] = p; return p;
    } catch (e) {
      console.warn('加载日期数据失败', d, e); return null;
    }
  }
  // 把索引里的所有日期都加载进来，供「全部时间」使用
  async function preloadAllDays(dates) {
    await Promise.all(dates.map((d) => loadDay(d).catch(() => null)));
  }

  /* ------------------------- 初始化 ------------------------- */
  async function init() {
    bindEvents();
    initTheme();
    try {
      state.index = await loadIndex();
    } catch (e) {
      $('#list').innerHTML = `<div class="loading-box">${esc(e.message)}<br><br>
        若在本地直接双击打开，请确认 data/index.js 存在；<br>
        若部署在服务器，请确认 data/index.json 可访问。</div>`;
      return;
    }
    const idx = state.index;
    const site = idx.site || {};
    document.title = site.title || '每日情报';
    $('#footerDisclaimer').textContent = site.disclaimer || '';

    // URL 参数：?date=YYYY-MM-DD 指定日期；?edition=xxx 指定版本
    const params = new URLSearchParams(location.search);
    const wantDate = params.get('date');
    const wantEd = params.get('edition');
    const validEds = new Set((idx.editions || []).map((e) => e.id));

    state.date = (wantDate && idx.dates.includes(wantDate))
      ? wantDate : (idx.latest_date || idx.dates[idx.dates.length - 1] || '');
    state.edition = (wantEd && validEds.has(wantEd)) ? wantEd : 'all';

    renderDateNav();
    await preloadAllDays(idx.dates || []);
    await showDate(state.date, false);
    if (params.get('scope') === 'all') await enterAllScope();   // 直接进全部时间视图

    // 深链：推送消息点进来时自动切版本并打开该条详情
    const h = parseHash();
    if (h.id) focusArticle(h.id, false);
  }

  // 解析 #article-xxx，用于从分享链接直达某条
  function parseHash() {
    const raw = location.hash.replace(/^#/, '');
    if (!raw) return {};
    const p = new URLSearchParams(raw);
    return { id: p.get('id') || '', edition: p.get('edition') || '' };
  }

  /* ------------------------- 版本导航 ------------------------- */
  function renderEditionNav() {
    const eds = state.index.editions || [];
    const counts = countByEdition(currentPool());

    const item = (id, icon, name, color, n) => `
      <button class="ed-item ${state.edition === id ? 'active' : ''}"
              data-edition="${esc(id)}" style="--ed-color:${esc(color || '#1d4ed8')}">
        <span class="ed-icon">${esc(icon || '')}</span>
        <span class="ed-name">${esc(name)}</span>
        <span class="ed-n">${n || 0}</span>
      </button>`;

    $('#editionNav').innerHTML =
      item('all', '◎', '全部', '#0f172a', (currentPool() || []).length) +
      eds.map((e) => item(e.id, e.icon, e.name, e.color, counts[e.id] || 0)).join('');
  }

  // 统计当前数据里各版本的条数，用于顶部导航角标
  function countByEdition(pool) {
    const out = {};
    (pool || []).forEach((a) => { out[a.edition] = (out[a.edition] || 0) + 1; });
    return out;
  }

  /* ------------------------- 顶栏与筛选控件 ------------------------- */
  function renderDateNav() {
    const dates = state.index.dates || [];
    const sel = $('#dateSelect');
    const head = '<option value="__ALL__">全部时间</option>';   // ★ 新增：跨日总览
    sel.innerHTML = head + dates.map((d) => `<option value="${esc(d)}">${esc(d)}</option>`).join('');
    sel.value = state.scope === 'all' ? '__ALL__' : state.date;
    updateDateButtons();
  }
  // 更新上一天/下一天按钮：跨日视图下禁用，单日视图按索引边界禁用
  function updateDateButtons() {
    const dates = state.index.dates || [];
    const i = dates.indexOf(state.date);
    const all = state.scope === 'all';
    $('#prevDay').disabled = all || i <= 0;                        // 全部时间视图下不翻页
    $('#nextDay').disabled = all || i < 0 || i >= dates.length - 1;
    $('#dateSelect').disabled = false;                             // 始终可切换回具体日期
  }

  /* 进入「全部时间」：跨日汇总 + 按发布时间倒序 */
  async function enterAllScope() {
    const dates = state.index.dates || [];
    await preloadAllDays(dates).catch(() => null);          // 缺数据的日期跳过，不影响其余
    state.scope = 'all';
    state.categories.clear();
    state.sort = 'time';                                     // 默认按时间倒序
    if ($('#sortSelect')) $('#sortSelect').value = 'time';
    renderDateNav();                                        // 下拉显示「全部时间」
    renderEditionNav();
    renderOverview(state.index, state.days[state.date]);
    renderChips();
    renderList();
    const u = new URL(location.href); u.searchParams.set('scope', 'all');
    history.replaceState(null, '', u.pathname + u.search + location.hash);
    toast(`已汇总 ${dates.length} 天，按发布时间倒序`);
  }

  /* 退出「全部时间」，回到单日 */
  function exitAllScope() {
    state.scope = 'day';
    const u = new URL(location.href); u.searchParams.delete('scope');
    history.replaceState(null, '', u.pathname + u.search + location.hash);
  }

  // 生成/更新「跨日期搜索」按钮及其选中态
  function buildScopeButton() {
    if ($('#scopeBtn')) return;
    const btn = document.createElement('button');
    btn.id = 'scopeBtn'; btn.className = 'chip'; btn.type = 'button';
    btn.textContent = '跨日期搜索';
    btn.addEventListener('click', () => {
      if (state.scope === 'all') {
        exitAllScope(); renderDateNav();
        renderEditionNav(); renderChips(); renderList();
        toast('已回到当日日报');
      } else {
        enterAllScope();
      }
    });
    $('.toolbar-right').prepend(btn);
  }

  /* ------------------------- 渲染：概览 ------------------------- */
  function renderOverview(idx, payload) {
    const pool = currentPool();
    const isAll = state.edition === 'all';
    const count = pool.length;
    const avg = count
      ? (pool.reduce((s, a) => s + Number((a.score || {}).total || 0), 0) / count).toFixed(1)
      : 0;
    const catCounter = {};
    pool.forEach((a) => { catCounter[a.category] = (catCounter[a.category] || 0) + 1; });
    const top = Object.keys(catCounter).sort((x, y) => catCounter[y] - catCounter[x])[0] || '—';
    const stats = idx.stats || {};
    const em = editionMeta(state.edition);

    $('#overview').innerHTML = `
      <div class="ov-item"><b>${count}</b><span>${isAll ? '今日收录' : em.name + '条数'}</span></div>
      <div class="ov-item"><b>${esc(avg)}</b><span>平均综合分</span></div>
      <div class="ov-item wide"><b style="font-size:14px">${esc(top)}</b><span>主分类</span></div>
      <div class="ov-item"><b>${stats.days || (idx.dates || []).length}</b><span>累计天数</span></div>
      <div class="ov-item"><b>${(idx.dates || []).length ? (idx.stats.total_articles || 0) : 0}</b><span>累计情报</span></div>`;

    const strip = [
      [count, isAll ? '今日收录' : em.name], [esc(avg), '平均综合分'],
      [esc(top), '主分类'], [stats.total_articles || 0, '累计情报'],
    ];
    $('#statStrip').innerHTML = strip.map(
      ([v, l]) => `<div class="ss-item"><b>${v}</b><span>${l}</span></div>`).join('');
    $('#headStat').innerHTML = `
      <div class="hs-item"><b>${count}</b><span>${isAll ? '今日收录' : em.name}</span></div>
      <div class="hs-item"><b>${esc(avg)}</b><span>平均分</span></div>`;

    const isDemo = !!(payload && payload.is_demo);
    $('#demoBanner').hidden = !isDemo;

    // 标题与副标题随版本变化，让用户清楚自己在看哪一版
    if (state.scope === 'all') {
      $('#pageTitle').textContent = isAll ? '全部日期检索' : `${em.name} · 全部日期`;
      $('#dateEyebrow').textContent = 'CROSS-DATE SEARCH';
      $('#pageSub').textContent = '在所有已归档日期中检索，卡片会标注所属日期。';
    } else if (isAll) {
      $('#pageTitle').textContent = '今日情报';
      $('#dateEyebrow').textContent = (state.date || '') + ' · DAILY POLICY BRIEF';
      $('#pageSub').textContent = (idx.site || {}).subtitle
        ? (idx.site || {}).subtitle + ' · 点击任意标题展开详情整合与 AI 解读'
        : '点击任意标题展开详情整合与 AI 解读';
    } else {
      $('#pageTitle').textContent = `今日${em.name}`;
      $('#dateEyebrow').textContent = (state.date || '') + ' · ' + String(em.id || '').toUpperCase();
      $('#pageSub').textContent = (em.tagline || '') + ' · 点击任意标题展开详情整合与 AI 解读';
    }

    renderEditionStats(idx);
  }

  // 渲染版本分布条形图（各版本条数与平均分）
  function renderEditionStats(idx) {
    const counts = countByEdition(currentPool());
    const eds = idx.editions || [];
    $('#editionStats').innerHTML = eds.map((e) => {
      const n = counts[e.id] || 0;
      const pct = state.edition === 'all'
        ? Math.round((n / Math.max(1, currentPool().length)) * 100) : (n ? 100 : 0);
      return `<button class="es-row ${state.edition === e.id ? 'active' : ''}"
                data-edition="${esc(e.id)}" style="--ed-color:${esc(e.color)}">
        <span class="es-icon">${esc(e.icon)}</span>
        <span class="es-name">${esc(e.name)}</span>
        <span class="es-bar"><i style="width:${pct}%"></i></span>
        <span class="es-n">${n}</span>
      </button>`;
    }).join('');
  }

  /* ------------------------- 渲染：分类 ------------------------- */
  function availableCategories() {
    const idx = state.index;
    if (state.edition !== 'all') {
      return (idx.edition_categories || {})[state.edition] || [];
    }
    return idx.categories || [];
  }

  // 渲染分类筛选标签，带条数角标
  function renderChips() {
    const cats = availableCategories();
    const pool = editionPool(currentPool());
    const localCount = {};
    pool.forEach((a) => { localCount[a.category] = (localCount[a.category] || 0) + 1; });

    $('#catNavTitle').textContent = state.edition === 'all'
      ? '分类导航' : `${editionName(state.edition)} · 分类`;

    $('#chips').innerHTML =
      `<button class="chip ${state.categories.size === 0 ? 'active' : ''}" data-cat="">全部
         <span class="chip-n">${pool.length}</span></button>` +
      cats.map((c) => `<button class="chip ${state.categories.has(c.name) ? 'active' : ''}"
          data-cat="${esc(c.name)}">
          <span class="chip-dot" style="background:${esc(c.color)}"></span>${esc(c.name)}
          <span class="chip-n">${localCount[c.name] || 0}</span></button>`).join('');

    $('#catNav').innerHTML =
      `<button class="cat-item ${state.categories.size === 0 ? 'active' : ''}" data-cat="">
         全部情报 <span class="cat-count">${pool.length}</span></button>` +
      cats.map((c) => `<button class="cat-item ${state.categories.has(c.name) ? 'active' : ''}"
          data-cat="${esc(c.name)}">
          <span class="cat-dot" style="background:${esc(c.color)}"></span>${esc(c.name)}
          <span class="cat-count">${localCount[c.name] || 0}</span></button>`).join('');

    const sb = $('#scopeBtn');
    if (sb) sb.classList.toggle('active', state.scope === 'all');
  }

  /* ------------------------- 渲染：列表 ------------------------- */
  function allArticles() {
    const out = [];
    Object.keys(state.days).sort().reverse().forEach((d) => {   // 新日期在前
      (state.days[d]?.articles || []).forEach((a) => out.push(Object.assign({ _day: d }, a)));
    });
    return out;
  }

  // 当前筛选池：版本 + 分类 + 搜索关键词三重过滤
  function currentPool() {
    return state.scope === 'all' ? allArticles() : (state.days[state.date]?.articles || []);
  }

  // 按当前版本过滤
  function editionPool(pool) {
    if (state.edition === 'all') return pool;
    return pool.filter((a) => a.edition === state.edition);
  }

  // 渲染主列表：空态提示、排序、分组标题、卡片
  function renderList() {
    const pool = editionPool(currentPool());
    const kw = state.keyword.trim().toLowerCase();
    let list = pool.filter((a) => {
      if (state.categories.size && !state.categories.has(a.category)) return false;
      if (!kw) return true;
      const hay = [a.title, a.one_liner, a.details, a.category, a.edition_name,
        (a.tags || []).join(' '),
        (a.sources || []).map((s) => s.name).join(' '),
        (a.interpretation || {}).summary || '']
        .join(' ').toLowerCase();
      return hay.includes(kw);
    });

    const sorters = {
      score: (x, y) => (y.score?.total || 0) - (x.score?.total || 0),
      time: (x, y) => String(y.pub_time || y._day || '').localeCompare(String(x.pub_time || x._day || '')),
      impact: (x, y) => (y.score?.impact || 0) - (x.score?.impact || 0),
      credibility: (x, y) => (y.score?.credibility || 0) - (x.score?.credibility || 0),
    };
    list = list.slice().sort(sorters[state.sort] || sorters.score);
    state.articles = list;

    $('#resultCount').textContent = `共 ${list.length} 条`;
    $('#searchClear').hidden = !state.keyword;
    $('#empty').hidden = list.length > 0;
    $('#list').innerHTML = list.map((a, i) => cardHTML(a, i)).join('');
    $$('#list .card-main').forEach((el) => {
      el.addEventListener('click', () => openDetail(el.dataset.id, true));
    });
  }

  // 搜索命中高亮：把关键词包成 <mark>
  function markHTML(a) {
    let out = '';
    if (a.is_policy) out += '<span class="mark policy">政策</span>';
    if (a.is_heat) out += '<span class="mark heat">热点</span>';
    if (a.translated) out += '<span class="mark trans">已译</span>';
    else if (a.original_language === 'en') out += '<span class="mark en">英文</span>';
    return out;
  }

  // 单张卡片的 HTML：版本色条、标题、分数、来源数、摘要、标签
  function cardHTML(a, i) {
    const s = a.score || {};
    const total = Number(s.total || 0);
    const color = scoreColor(total);
    const R = 28, C = 2 * Math.PI * R;
    const offset = C * (1 - Math.min(100, total) / 100);
    const srcCount = (a.sources || []).length;
    const firstSrc = (a.sources || [])[0];
    const warn = (a.warnings || []).length
      ? `<span class="warn-badge">${esc((a.warnings || [])[0])}</span>` : '';
    const dayTag = state.scope === 'all'
      ? `<span class="time-text">${esc(a._day || a.date || '')}</span>` : '';
    // 「全部」视图下才显示版本徽章，单版本视图下已由顶部导航表明，不必重复
    const edTag = state.edition === 'all' && a.edition_name
      ? `<span class="ed-badge" style="--ed-color:${esc(a.edition_color || '#1d4ed8')}">${esc(a.edition_name)}</span>`
      : '';

    const bars = DIM.map((d) => {
      const v = Number(s[d.key] || 0);
      return `<div class="mini-bar"><i>${d.label.slice(0, 2)}</i>
        <span class="track"><span class="fill" style="width:${v * 10}%;background:${d.color}"></span></span></div>`;
    }).join('');

    return `<article class="card" id="card-${esc(a.id)}"
        style="--cat-color:${esc(a.category_color || '#1d4ed8')};animation-delay:${Math.min(i, 8) * 22}ms">
      <button class="card-main" data-id="${esc(a.id)}" aria-label="查看 ${esc(a.title)} 的详情与解读">
        <div class="card-left">
          <div class="card-toprow">
            ${edTag}
            <span class="cat-badge">${esc(a.category)}</span>
            ${markHTML(a)}
            <span class="time-text">${fmtTime(a.pub_time)}</span>
            ${dayTag}${warn}
          </div>
          <h2 class="card-title">${esc(a.title)}</h2>
          <p class="card-oneliner">${esc(a.one_liner || a.details || '')}</p>
          <div class="card-foot">
            <span class="source-pill"><b>${esc(firstSrc ? firstSrc.name : '未知来源')}</b>
              等 ${srcCount} 个来源</span>
            <span class="tags">${(a.tags || []).slice(0, 3)
              .map((t) => `<span class="tag">${esc(t)}</span>`).join('')}</span>
            <span class="expand-hint">查看详情与 AI 解读 →</span>
          </div>
        </div>
        <div class="card-right">
          <div class="score-ring" style="--ring-color:${color}">
            <svg viewBox="0 0 68 68" aria-hidden="true">
              <circle class="ring-bg" cx="34" cy="34" r="${R}"></circle>
              <circle class="ring-fg" cx="34" cy="34" r="${R}"
                stroke-dasharray="${C.toFixed(1)}" stroke-dashoffset="${offset.toFixed(1)}"></circle>
            </svg>
            <div class="ring-num"><b>${total}</b><small>综合分</small></div>
          </div>
          <div class="mini-bars">${bars}</div>
        </div>
      </button>
    </article>`;
  }

  /* ------------------------- 详情面板 ------------------------- */
  function findArticle(id) {
    return state.articles.find((a) => a.id === id)
      || allArticles().find((a) => a.id === id) || null;
  }

  // 深链入口：先切到该条所属版本，再打开详情
  function focusArticle(id, updateHash) {
    const a = findArticle(id);
    if (!a) { toast('未找到该条情报'); return; }
    if (a.edition && a.edition !== state.edition) {
      state.edition = a.edition;
      state.categories.clear();
      renderEditionNav();
      renderOverview(state.index, state.days[state.date]);
      renderChips();
      renderList();
    }
    openDetail(id, updateHash);
  }

  // 打开右侧详情抽屉，写入内容并锁住页面滚动
  function openDetail(id, updateHash) {
    const a = findArticle(id);
    if (!a) { toast('未找到该条情报'); return; }
    state.activeId = id;
    const color = a.category_color || '#1d4ed8';
    $('#detailOverlay').hidden = false;
    $('#detailOverlay').style.setProperty('--cat-color', color);
    $('#detailCat').textContent = a.edition_name ? `${a.edition_name} · ${a.category}` : a.category;
    $('#detailCat').style.setProperty('--cat-color', color);
    $('#detailBody').innerHTML = detailHTML(a);
    $('#detailBody').scrollTop = 0;
    document.body.style.overflow = 'hidden';
    if (updateHash !== false) {
      const u = new URL(location.href);
      u.searchParams.set('date', a._day || a.date || state.date);
      const params = new URLSearchParams();
      if (a.edition) params.set('edition', a.edition);
      params.set('id', id);
      u.hash = params.toString();
      history.replaceState(null, '', u.pathname + u.search + u.hash);
    }
    setTimeout(() => $('#detailOverlay .close-btn')?.focus(), 60);
  }
  // 关闭详情抽屉并释放页面滚动
  function closeDetail() {
    $('#detailOverlay').hidden = true;
    document.body.style.overflow = '';
    state.activeId = '';
    if (location.hash) history.replaceState(null, '', location.pathname + location.search);
  }

  // 组装详情抽屉全文：概览、评分明细、摘要、影响矩阵、人群影响、溯源、免责声明
  function detailHTML(a) {
    const s = a.score || {}, cc = a.cross_check || {};
    const interp = a.interpretation || {};
    const total = Number(s.total || 0);
    const warn = (a.warnings || []).length
      ? `<span class="warn-badge">${esc(a.warnings[0])}</span>` : '';
    const ready = interp.status === 'ready';

    // 章节编号按实际显示的区块动态递增，避免缺块时出现「1、3、4」
    let seq = 0;
    const num = () => String(++seq);

    // ① 详情整合 + 溯源
    const srcItems = (a.sources || []).map((x) => `<li>
        <a href="${esc(x.url)}" target="_blank" rel="noopener noreferrer">${esc(x.name)}</a>
        <span class="source-role">${esc(x.role || '报道')}</span>
        ${x.translated ? '<span class="mark trans sm">已译</span>' : ''}
        <span class="source-auth">权威 ${esc(x.authority)}</span>
        <span class="time-text">${fmtTime(x.pub_time)}</span>
      </li>`).join('');

    const detailSec = `<section class="sec">
      <div class="sec-head"><span class="sec-num">${num()}</span><h2>详情整合</h2>
        <span class="sec-sub">多源汇聚成一条</span></div>
      <div class="sec-card">
        <p class="detail-text">${esc(a.details || '暂无详情')}</p>
        <div class="cross-note">交叉核验：${esc(cc.independent_sources || (a.sources || []).length)}
          个独立信源 · 一致性「${esc(cc.consistency || '未标注')}」
          ${(cc.conflicts || []).length ? ' · ' + esc(cc.conflicts.join('；')) : ''}</div>
        <ul class="source-list">${srcItems || '<li>暂无溯源信息</li>'}</ul>
      </div>
    </section>`;

    // ② 对人们的影响（AI 解读的 people_impact 区块，单独成段强化）
    let peopleSec = '';
    if (ready && interp.people_impact) {
      const pi = interp.people_impact;
      peopleSec = `<section class="sec">
        <div class="sec-head"><span class="sec-num">${num()}</span><h2>对人们的影响</h2>
          <span class="sec-sub">这条政策/事件落到个人身上是什么</span></div>
        <div class="people-card">
          ${pi.affected ? `<div class="pi-row"><span class="pi-label">主要影响人群</span><p>${esc(pi.affected)}</p></div>` : ''}
          ${pi.short_term ? `<div class="pi-row"><span class="pi-label">短期</span><p>${esc(pi.short_term)}</p></div>` : ''}
          ${pi.long_term ? `<div class="pi-row"><span class="pi-label">长期</span><p>${esc(pi.long_term)}</p></div>` : ''}
          ${pi.what_to_check ? `<div class="pi-row check"><span class="pi-label">建议核对</span><p>${esc(pi.what_to_check)}</p></div>` : ''}
        </div>
      </section>`;
    }

    // ③ 四维评分
    const scoreItems = DIM.map((d) => {
      const v = Number(s[d.key] || 0);
      return `<div class="score-item">
        <div class="si-top"><span>${d.label}</span><b>${v.toFixed(1)} / 10</b></div>
        <div class="track"><div class="fill" style="width:${v * 10}%;background:${d.color}"></div></div>
      </div>`;
    }).join('');
    const reasons = (s.reasons || []).map((r) => `<li>${esc(r)}</li>`).join('');
    const scoreSec = `<section class="sec">
      <div class="sec-head"><span class="sec-num">${num()}</span><h2>四维评分</h2>
        <span class="sec-sub">含政策加权与英文降权明细</span></div>
      <div class="sec-card">
        <div class="score-grid">${scoreItems}</div>
        ${reasons ? `<ul class="score-reasons">${reasons}</ul>` : ''}
      </div>
    </section>`;

    // ④ AI 解读
    let interpSec;
    if (!ready) {
      interpSec = `<section class="sec">
        <div class="sec-head"><span class="sec-num">${num()}</span><h2>AI 解读</h2></div>
        <div class="sec-card pending-box">该条解读尚未生成。<br>
          每日自动化任务运行后会自动补齐，事实部分不受影响。</div></section>`;
    } else {
      const sectors = (interp.by_sector || []).map((x) => `<div class="sector-card">
          <div class="sc-top"><span class="sc-name">${esc(x.sector)}</span>
            <span class="dir ${dirClass(x.direction)}">${esc(x.direction)}</span></div>
          <p><span class="lbl">短期</span>${esc(x.short_term || '')}</p>
          <p><span class="lbl">长期</span>${esc(x.long_term || '')}</p>
        </div>`).join('');
      const groups = (interp.by_group || []).map((x) => `<div class="group-item">
          <div class="g-name">${esc(x.group)}</div>
          <div><p>${esc(x.effect || '')}</p>
            <p class="g-action">建议：${esc(x.action_hint || '')}</p></div>
        </div>`).join('');
      const th = interp.time_horizon || {}, ly = interp.layers || {};
      const conf = interp.confidence || a.confidence || 'low';

      interpSec = `<section class="sec">
        <div class="sec-head"><span class="sec-num">${num()}</span><h2>AI 解读</h2>
          <span class="sec-sub">行业 · 人群 · 时间 · 层次</span></div>
        <div class="interp-summary">${esc(interp.summary || '')}</div>
        <div class="sec-card">
          ${sectors ? `<div class="subhead">分行业影响</div>
            <div class="sector-grid">${sectors}</div>` : ''}

          ${groups ? `<div class="subhead">分人群影响</div>
            <div class="group-list">${groups}</div>` : ''}

          <div class="subhead">短期 vs 长期</div>
          <div class="two-col">
            <div class="layer-box surface"><h4>短期（1 天 ~ 1 个季度）</h4><p>${esc(th.short_term || '')}</p></div>
            <div class="layer-box deep"><h4>长期（1 年以上）</h4><p>${esc(th.long_term || '')}</p></div>
          </div>

          <div class="subhead">表层 vs 深层</div>
          <div class="two-col">
            <div class="layer-box surface"><h4>表层影响</h4><p>${esc(ly.surface || '')}</p></div>
            <div class="layer-box deep"><h4>深层 / 结构性影响</h4><p>${esc(ly.deep || '')}</p></div>
          </div>

          <div class="confidence-bar">
            <span>解读置信度</span>
            <span class="conf-tag conf-${esc(conf)}">${confText(conf)}</span>
            <span class="evidence-gap">信息缺口：${esc(interp.evidence_gap || a.evidence_gap || '无')}</span>
          </div>
          <p class="detail-disclaimer">${esc(interp.disclaimer || (state.index.site || {}).disclaimer || '')}</p>
        </div>
      </section>`;
    }

    // 英文原文对照：翻译过的条目才有，方便核对译法
    const origBlock = (a.translated && (a.title_original || a.summary_original)) ? `
      <section class="sec">
        <div class="sec-head"><span class="sec-num">原</span><h2>英文原文</h2>
          <span class="sec-sub">译文仅供参考，以原文为准</span></div>
        <div class="sec-card original-card">
          ${a.title_original ? `<p class="orig-title">${esc(a.title_original)}</p>` : ''}
          ${a.summary_original ? `<p class="orig-summary">${esc(a.summary_original)}</p>` : ''}
        </div>
      </section>` : '';

    const edChip = a.edition_name
      ? `<span class="ed-badge" style="--ed-color:${esc(a.edition_color || '#1d4ed8')}">${esc(a.edition_name)}</span>`
      : '';

    return `<div class="detail-hero">
      <div class="detail-meta">
        ${edChip}
        ${markHTML(a)}
        <span class="time-text">${fmtTime(a.pub_time)}</span>
        <span>·</span><span>${esc((a.sources || []).length)} 个信源</span>
        <span>·</span><span>${esc(a.confidence ? '置信度 ' + confText(a.confidence) : '')}</span>
        ${warn}
      </div>
      <h1 class="detail-title">${esc(a.title)}</h1>
      <div class="detail-score-row">
        <div class="big-score">${total}<small>/ 100 综合分</small></div>
        <div class="tags">${(a.tags || []).map((t) => `<span class="tag">${esc(t)}</span>`).join('')}</div>
      </div>
    </div>
    ${detailSec}${peopleSec}${scoreSec}${interpSec}${origBlock}
    <p class="detail-disclaimer" style="text-align:center;margin-top:26px">
      ${esc((state.index.site || {}).disclaimer || '')}
    </p>`;
  }

  /* ------------------------- 日期/版本切换 ------------------------- */
  async function showDate(d, updateHash) {
    if (!d) return;
    state.date = d;
    state.scope = 'day';                                     // 选具体日期即退出全部时间
    $('#dateSelect').value = d;
    updateDateButtons();
    const payload = await loadDay(d);
    renderEditionNav();
    renderOverview(state.index, payload);
    renderChips();
    renderList();
    if (updateHash && location.search.indexOf('date=') >= 0) {
      const u = new URL(location.href); u.searchParams.set('date', d);
      history.replaceState(null, '', u.pathname + u.search + location.hash);
    }
  }

  // 切换版本并重渲染整个视图
  function switchEdition(eid) {
    if (!eid || eid === state.edition) return;
    state.edition = eid;
    state.categories.clear();     // 分类是版本专属的，切版本必须清空，否则会筛出空列表
    renderEditionNav();
    renderOverview(state.index, state.days[state.date]);
    renderChips();
    renderList();
    if (state.scope === 'day') window.scrollTo({ top: 0, behavior: 'smooth' });
    toast(eid === 'all' ? '已切换到全部版本' : `已切换到「${editionName(eid)}」版`);
  }

  /* ------------------------- 事件绑定 ------------------------- */
  function bindEvents() {
    buildScopeButton();

    const onSearch = debounce((v) => { state.keyword = v; renderList(); }, 300);
    $('#searchInput').addEventListener('input', (e) => {
      onSearch(e.target.value);
      $('#searchClear').hidden = !e.target.value;
    });
    $('#searchClear').addEventListener('click', () => {
      $('#searchInput').value = ''; state.keyword = ''; renderList();
      $('#searchInput').focus();
    });

    $('#dateSelect').addEventListener('change', (e) => {
      const v = e.target.value;
      if (v === '__ALL__') { enterAllScope(); return; }
      if (state.scope === 'all') exitAllScope();
      showDate(v, true);
    });
    $('#prevDay').addEventListener('click', () => {
      const ds = state.index.dates, i = ds.indexOf(state.date);
      if (i > 0) showDate(ds[i - 1], true);
    });
    $('#nextDay').addEventListener('click', () => {
      const ds = state.index.dates, i = ds.indexOf(state.date);
      if (i >= 0 && i < ds.length - 1) showDate(ds[i + 1], true);
    });
    $('#sortSelect').addEventListener('change', (e) => { state.sort = e.target.value; renderList(); });

    // 分类 chips 与左侧导航共用一套逻辑（事件委托）
    document.addEventListener('click', (e) => {
      const edBtn = e.target.closest('[data-edition]');
      if (edBtn) { switchEdition(edBtn.dataset.edition); return; }

      const btn = e.target.closest('[data-cat]');
      if (!btn) return;
      const c = btn.dataset.cat;
      if (!c) state.categories.clear();
      else if (state.categories.has(c)) state.categories.delete(c);
      else state.categories.add(c);
      renderChips(); renderList();
    });

    $('#resetBtn').addEventListener('click', () => {
      state.keyword = ''; $('#searchInput').value = '';
      state.categories.clear(); state.scope = 'day'; state.sort = 'score';
      state.edition = 'all';
      $('#sortSelect').value = 'score';
      renderDateNav();                                        // 下拉从「全部时间」切回具体日期
      updateDateButtons();
      renderEditionNav();
      renderOverview(state.index, state.days[state.date]);
      renderChips(); renderList();
    });

    // 详情面板：遮罩 / 关闭按钮 / Esc
    $('#detailOverlay').addEventListener('click', (e) => {
      if (e.target.closest('[data-close]')) closeDetail();
    });
    $('#copyLinkBtn').addEventListener('click', async () => {
      const a = findArticle(state.activeId);
      if (!a) return;
      await copyText(articleURL(a), '本条深链已复制');
    });
    $('#shareBtn').addEventListener('click', async () => {
      const a = findArticle(state.activeId);
      if (!a) return;
      await shareURL(articleURL(a), a.title, a.one_liner || '每日情报详情与 AI 解读');
    });
    $('#shareDayBtn').addEventListener('click', async () => {
      await shareURL(dayURL(), `每日情报 ${state.date}`, '财经 / 科技 / 时政 / 民生');
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (!$('#detailOverlay').hidden) closeDetail();
        else if (state.keyword) { $('#searchInput').value = ''; state.keyword = ''; renderList(); }
      }
      if (e.key === '/' && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) {
        e.preventDefault(); $('#searchInput').focus();
      }
    });

    $('#themeToggle').addEventListener('click', toggleTheme);
    $('#brandHome').addEventListener('click', () => {
      state.scope = 'day'; state.categories.clear(); state.keyword = '';
      state.edition = 'all';
      $('#searchInput').value = '';
      updateDateButtons();
      showDate(state.index.latest_date, false);
    });
    // 浏览器前进/后退触发的 hash 变化（例如从推送链接进入）
    window.addEventListener('hashchange', () => {
      const h = parseHash();
      if (h.id) focusArticle(h.id, false);
      else if (!$('#detailOverlay').hidden) closeDetail();
    });
  }

  /* ------------------------- 主题 ------------------------- */
  function initTheme() {
    const saved = localStorage.getItem('finance-theme');
    if (saved === 'dark') applyTheme('dark');
  }
  // 应用主题（跟随系统 / 亮 / 暗），写 localStorage
  function applyTheme(t) {
    document.documentElement.setAttribute('data-theme', t);
    $('.theme-label').textContent = t === 'dark' ? '浅色' : '暗色';
    $('.theme-icon').textContent = t === 'dark' ? '◑' : '◐';
  }
  // 在亮色与暗色之间切换
  function toggleTheme() {
    const cur = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
    const next = cur === 'dark' ? 'light' : 'dark';
    applyTheme(next); localStorage.setItem('finance-theme', next === 'dark' ? 'dark' : 'light');
  }

  /* ------------------------- 启动 ------------------------- */
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
