/**
 * 渲染进程：时间轴渲染 + 悬浮窗交互（把手拖动 / 右键菜单）
 * 数据源：通过 desktopAPI.readCsv() 读取本地 CSV → CSVParser 解析
 */
(function () {
  'use strict';

  // 今天锚点：始终跟随系统当前日期（含完整年月日，跨月/跨年正确）。
  // 不再硬编码为数据快照的 19 号；每次读取都取一次系统时钟。
  function getToday() {
    const n = new Date();
    return { y: n.getFullYear(), m: n.getMonth() + 1, d: n.getDate() };
  }
  const MID_GAP = 20, NEAR_GAP = 28;
  const WEEK = ['日', '一', '二', '三', '四', '五', '六'];

  /* ---------- 日期模型（需求1/2）----------
   * 原实现把日期硬编码为「2026-12 + 日号」，无法跨月。这里改为「日期序号」：
   * 以 2026-12-01 为第 0 天，任意日期 = 基准 + N 天，可自然跨月/跨年。
   * 事件仍来自 CSV 的完整 y/m/d；连续轴、刻度、节假日判断都基于序号。
   */
  const BASE = new Date(2026, 11, 1);
  const DAY_MS = 86400000;
  function idxFromYMD(y, m, d) {
    return Math.round((new Date(y, m - 1, d) - BASE) / DAY_MS);
  }
  // 今天的日期序号（基于系统时钟，每次调用都重新取当天，跨零点自动跟随）
  function getTodayIdx() {
    const t = getToday();
    return idxFromYMD(t.y, t.m, t.d);
  }
  function ymdFromIdx(idx) {
    const dt = new Date(BASE.getTime() + idx * DAY_MS);
    return { y: dt.getFullYear(), m: dt.getMonth() + 1, d: dt.getDate(), idx };
  }
  function keyFromIdx(idx) {
    const t = ymdFromIdx(idx);
    return `${t.y}-${String(t.m).padStart(2, '0')}-${String(t.d).padStart(2, '0')}`;
  }
  function dowFromIdx(idx) {
    const dt = new Date(BASE.getTime() + idx * DAY_MS);
    return '周' + WEEK[dt.getDay()];
  }
  function isWeekend(idx) {
    const w = new Date(BASE.getTime() + idx * DAY_MS).getDay();
    return w === 0 || w === 6;
  }

  /* ---------- 中国法定节假日（国务院办公厅放假安排）----------
   * 放假日区间 [起, 止]（含首尾），用日期序号存储；调休上班日单独标记。
   * 覆盖 2026、2027 两年（当前时间轴滚动范围）。数据可按需扩充。
   */
  const HOLIDAY_RANGES = [
    // 2026
    ['元旦', '2026-01-01', '2026-01-03'],
    ['春节', '2026-02-15', '2026-02-23'],
    ['清明节', '2026-04-04', '2026-04-06'],
    ['劳动节', '2026-05-01', '2026-05-05'],
    ['端午节', '2026-06-19', '2026-06-21'],
    ['中秋节', '2026-09-25', '2026-09-27'],
    ['国庆节', '2026-10-01', '2026-10-07'],
    // 2027
    ['元旦', '2027-01-01', '2027-01-03'],
    ['春节', '2027-02-05', '2027-02-13'],
    ['清明节', '2027-04-03', '2027-04-05'],
    ['劳动节', '2027-05-01', '2027-05-05'],
    ['端午节', '2027-06-09', '2027-06-09'],
    ['中秋节', '2027-09-15', '2027-09-15'],
    ['国庆节', '2027-10-01', '2027-10-07']
  ];
  const HOLIDAY_MAP = Object.create(null); // key(YYYY-MM-DD) -> 节日名
  const parseKey = (s) => { const [y, m, d] = s.split('-').map(Number); return idxFromYMD(y, m, d); };
  HOLIDAY_RANGES.forEach(([name, from, to]) => {
    for (let i = parseKey(from); i <= parseKey(to); i++) HOLIDAY_MAP[keyFromIdx(i)] = name;
  });
  // 调休上班日（周末但要上班）
  const WORKDAY_KEYS = new Set([
    '2026-01-04', '2026-02-14', '2026-02-28', '2026-05-09', '2026-09-20', '2026-10-10',
    '2027-01-31', '2027-02-14', '2027-05-08', '2027-09-26', '2027-10-09'
  ]);
  function holidayOf(idx) {
    const k = keyFromIdx(idx);
    if (HOLIDAY_MAP[k]) return { off: true, name: HOLIDAY_MAP[k] };
    if (WORKDAY_KEYS.has(k)) return { off: false, name: '调休上班' };
    // 周六、周日也标记「休」（非调休上班的普通周末）
    if (isWeekend(idx)) return { off: true, name: '周末' };
    return null;
  }

  /* ---------- 文字简化规则（右键设置面板管理，支持多 tab 分组）----------
   * 只作用于卡片里显示的文本，不改原始数据；完整文本仍保留在 data-full 里可悬停复制。
   * 结构：{ tabs: [{ name, rules:[{from,to}] }, ...] }
   * 每个 tab 是一组规则；渲染时按顺序把所有启用 tab 的规则依次替换。
   * 持久化在 localStorage，用户可在右键「文字简化设置」里自由增删。
   */
  const SIMPLIFY_STORE_KEY = 'timeline_simplify_v1';
  const DEFAULT_SIMPLIFY = {
    tabs: [
      {
        name: '公司前缀',
        rules: [
          { from: '渤海钻探工程有限公司库尔勒分公司', to: '' },
          { from: '渤海钻探工程有限公司', to: '' },
          { from: '渤海钻探管具与井控分公司', to: '' },
          { from: '渤海钻探工程技术研究院', to: '' },
          { from: '渤海钻探井下技术服务分公司', to: '' },
          { from: '渤海钻探井下作业分公司', to: '' },
          { from: '渤海钻探定向井分公司', to: '' },
          { from: '渤海钻探', to: '' }
        ]
      }
    ]
  };
  function loadSimplify() {
    try {
      const raw = localStorage.getItem(SIMPLIFY_STORE_KEY);
      if (raw) {
        const data = JSON.parse(raw);
        if (data && Array.isArray(data.tabs)) return data;
      }
    } catch (e) {}
    return JSON.parse(JSON.stringify(DEFAULT_SIMPLIFY));
  }
  function saveSimplify(data) {
    try { localStorage.setItem(SIMPLIFY_STORE_KEY, JSON.stringify(data)); } catch (e) {}
  }
  let simplifyData = loadSimplify();
  function simplifyText(text) {
    let s = String(text == null ? '' : text);
    for (const tab of simplifyData.tabs) {
      if (tab.enabled === false) continue;
      for (const r of (tab.rules || [])) {
        if (!r.from) continue;
        try { s = s.replace(new RegExp(r.from, 'g'), r.to || ''); } catch (e) {}
      }
    }
    return s.trim();
  }
  // HTML 属性转义：防止项目名里的引号/尖括号破坏属性
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/"/g, '&quot;')
      .replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  function fmtMoney(n) {
    const v = Number(n);
    if (!Number.isFinite(v)) return '—';
    return v.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  /* 文字过长时从尾部显示：用「…」+ 末尾字符替代默认的头部截断，便于看到关键后缀。
   * 性能：用离屏 canvas.measureText 量宽，全程不触碰 DOM 布局。原实现「写 textContent→读
   * scrollWidth」交替会对每个元素触发 ~log2(字数) 次强制同步布局，是 resize/渲染最大热点。
   * 这里批量读一次 clientWidth（一次布局），其余测量纯计算，最后一次性写回。
   */
  const measureCanvas = document.createElement('canvas');
  const measureCtx = measureCanvas.getContext('2d');
  const PREFIX = '▸';           // 复刻 .proj-name::before 的前缀
  const PREFIX_MARGIN = 5;      // ::before 的 margin-right
  function textW(str, font, spacing) {
    measureCtx.font = font;
    let w = measureCtx.measureText(str).width;
    if (spacing) w += spacing * Math.max(0, str.length - 1);
    return w;
  }
  function applyTailEllipsis() {
    const els = document.querySelectorAll('.proj-name');
    if (!els.length) return;
    const items = [];
    // 阶段 1：先还原完整文本并批量读几何（中间不写，只触发一次布局）
    els.forEach((el) => {
      const full = el.getAttribute('data-shown') || el.textContent || '';
      el.textContent = full;
      const cs = getComputedStyle(el);
      const font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
      const spacing = parseFloat(cs.letterSpacing) || 0;
      const padX = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight);
      const avail = el.clientWidth - padX;
      items.push({ el, full, font, spacing, avail });
    });
    // 阶段 2：canvas 测量 + 纯计算二分，最后一次性写回（全程无 DOM 读写交替）
    items.forEach((it) => {
      if (textW(PREFIX + it.full, it.font, it.spacing) + PREFIX_MARGIN <= it.avail) return;
      let lo = 0, hi = it.full.length;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (textW(PREFIX + '…' + it.full.slice(-mid), it.font, it.spacing) + PREFIX_MARGIN <= it.avail) lo = mid;
        else hi = mid - 1;
      }
      it.el.textContent = lo > 0 ? '…' + it.full.slice(-lo) : '…';
    });
  }

  const ICONS = {
    '开标': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 21V4"/><path d="M5 4h12l-2.5 4L17 12H5"/></svg>',
    '候选人公示到期': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/></svg>',
    '中标通知书待发送': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6"/><path d="M8.5 14h7M8.5 17.5h4.5"/></svg>',
    '已完成': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="m8.5 12 2.5 2.5 4.5-5"/></svg>',
    '文件编制': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6"/><path d="M8 13h8M8 17h5"/></svg>',
    '评标': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>'
  };

  const timeline = document.getElementById('timeline');
  const viewport = document.getElementById('viewport');
  const btnUp = document.getElementById('scrollUp');
  const btnDown = document.getElementById('scrollDown');
  const ctxMenu = document.getElementById('ctxMenu');
  const ctxChips = document.getElementById('ctxChips');
  const ctxOpacity = document.getElementById('ctxOpacity');
  const ctxOpacityVal = document.getElementById('ctxOpacityVal');
  const ctxPassVal = document.getElementById('ctxPassVal');
  const ctxOnlyLabeledVal = document.getElementById('ctxOnlyLabeledVal');
  const ctxAxisSideVal = document.getElementById('ctxAxisSideVal');
  const ctxSizeVal = document.getElementById('ctxSizeVal');
  const ctxWarnVal = document.getElementById('ctxWarnVal');
  const sizePanel = document.getElementById('sizePanel');
  const spSizeW = document.getElementById('spSizeW');
  const spSizeH = document.getElementById('spSizeH');
  const warnPanel = document.getElementById('warnPanel');
  const spWarnDays = document.getElementById('spWarnDays');
  const evalPanel = document.getElementById('evalPanel');
  const evalOwnerList = document.getElementById('evalOwnerList');
  const ctxEvalOwnerVal = document.getElementById('ctxEvalOwnerVal');
  const ctxLinkArcVal = document.getElementById('ctxLinkArcVal');
  const toastEl = document.getElementById('toast');

  /* ---------- 跨窗口共享的开关状态（与设置窗口通过 IPC 同步）---------- */
  const FILTER_STORE_KEY = 'timeline_filter_kinds_v1';
  const ONLY_LABELED_STORE_KEY = 'timeline_only_labeled_v1';
  const BG_OPACITY_STORE_KEY = 'timeline_bg_opacity_v1';
  // 六种事件卡片：默认全部开启。空集为旧版「全部」语义，兼容老用户已有存储。
  const ALL_KINDS = ['开标', '候选人公示到期', '中标通知书待发送', '已完成', '文件编制', '评标'];
  function isAllKinds(set) {
    return set.size === 0 || ALL_KINDS.every((k) => set.has(k));
  }
  function loadFilterKinds() {
    try {
      const raw = localStorage.getItem(FILTER_STORE_KEY);
      if (raw) {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr)) return arr.length === 0 ? new Set(ALL_KINDS) : new Set(arr);
      }
    } catch (e) {}
    return new Set(ALL_KINDS); // 默认开启所有卡片
  }
  function saveFilterKinds(set) {
    try { localStorage.setItem(FILTER_STORE_KEY, JSON.stringify([...set])); } catch (e) {}
  }
  function loadOnlyLabeled() {
    try { const raw = localStorage.getItem(ONLY_LABELED_STORE_KEY); if (raw !== null) return raw === '1'; }
    catch (e) {}
    return true;
  }
  function saveOnlyLabeled(v) {
    try { localStorage.setItem(ONLY_LABELED_STORE_KEY, v ? '1' : '0'); } catch (e) {}
  }
  function loadBgOpacity() {
    try {
      const raw = localStorage.getItem(BG_OPACITY_STORE_KEY);
      if (raw != null) { const n = Number(raw); if (Number.isFinite(n) && n >= 0 && n <= 1) return n; }
    } catch (e) {}
    return 0.1;
  }
  function saveBgOpacity(v) {
    try { localStorage.setItem(BG_OPACITY_STORE_KEY, String(v)); } catch (e) {}
  }

  /* ---------- 卡片阶段推进（周几后的打钩圆圈）----------
   * 点一次圆圈 → 卡片进入下一阶段：文件编制→开标→评标→公示到期→待发送→已完成→消失。
   * 只改外观（图标/颜色/标题/data-kind），项目内容不变；进度仅本次运行有效，不持久化。
   * 每张卡片以 `${日期序号}|${原始kind}` 为稳定标识，右键「重置卡片进度」清空。
   */
  const STAGE_CHAIN = ['文件编制', '开标', '评标', '候选人公示到期', '中标通知书待发送', '已完成'];
  const cardStageOffset = new Map(); // key -> 推进次数；消失=推进次数使索引超出链尾
  function cardStageKey(idx, baseKind) { return idx + '|' + baseKind; }
  // 返回该卡片当前应显示的 kind；null 表示已推进到「消失」
  function displayKindFor(idx, baseKind) {
    const base = STAGE_CHAIN.indexOf(baseKind);
    if (base < 0) return baseKind; // 未知 kind 不参与推进
    const off = cardStageOffset.get(cardStageKey(idx, baseKind)) || 0;
    // 「开标」点一次即消失：若本次推进的起点/终点是开标，直接判定为消失
    if (baseKind === '开标' && off >= 1) return null;
    const at = base + off;
    return at >= STAGE_CHAIN.length ? null : STAGE_CHAIN[at];
  }

  let P = {}, events = [], activeKinds = loadFilterKinds();
  let onlyLabeled = loadOnlyLabeled(); // 只显示有事件标签的日期（隐藏空白日），默认开启
  let showSubmit = false; // 标段数字点击切换：false=标段数量，true=递交家数（项目各标段取最大值）

  /* ---------- 评标数据源（腾讯文档开评标计划表 → data/evaluation.json）----------
   * 卡片内容：项目名称 / 评标日期 / 评标室；硬性规则：只显示今天及以后的评标，不显示今天以前。
   * 负责人筛选：默认显示全部负责人（空集 = 全部）；右键面板可多选，选中多个负责人时卡片显示负责人。
   */
  const EVAL_OWNERS_STORE_KEY = 'timeline_eval_owners_v1';
  const LINK_ARCS_STORE_KEY = 'timeline_link_arcs_v1';
  let evalRecords = [];                 // 全部评标记录（原始）
  let evalOwners = new Set();           // 数据里出现的所有负责人（用于筛选面板）
  let selectedEvalOwners = loadEvalOwners();
  let linkArcsOn = loadLinkArcs();      // 开标↔评标同名项目关联弧线开关，默认关

  function loadLinkArcs() {
    try {
      const raw = localStorage.getItem(LINK_ARCS_STORE_KEY);
      if (raw !== null) return raw === '1';
    } catch (e) {}
    return false;
  }
  function saveLinkArcs(v) {
    try { localStorage.setItem(LINK_ARCS_STORE_KEY, v ? '1' : '0'); } catch (e) {}
  }

  /* 日期颜色模式：开启后日期圆圈边框+字体固定黑色（不跟随事件卡片色），
   * 周末/法定节假日的日期改用红色；关闭则恢复按事件类型着色。默认开启。 */
  const DATE_MONO_STORE_KEY = 'timeline_date_mono_v1';
  function loadDateMono() {
    try { const raw = localStorage.getItem(DATE_MONO_STORE_KEY); if (raw !== null) return raw === '1'; }
    catch (e) {}
    return true;
  }
  let dateMono = loadDateMono();
  function applyDateMono(on) {
    dateMono = !!on;
    document.body.classList.toggle('date-mono', dateMono);
  }

  /* 隐藏窗口控件：拖动块 + 更早/更晚滚动按钮，让界面更简洁。默认关闭。 */
  const HIDE_CONTROLS_STORE_KEY = 'timeline_hide_controls_v1';
  function loadHideControls() {
    try { const raw = localStorage.getItem(HIDE_CONTROLS_STORE_KEY); if (raw !== null) return raw === '1'; }
    catch (e) {}
    return false;
  }
  function applyHideControls(on) {
    document.body.classList.toggle('hide-controls', !!on);
  }

  function loadEvalOwners() {
    try {
      const raw = localStorage.getItem(EVAL_OWNERS_STORE_KEY);
      if (raw) {
        const arr = JSON.parse(raw);
        // 空数组 = 用户选择了「全部」，保持空集
        if (Array.isArray(arr)) return new Set(arr);
      }
    } catch (e) {}
    return new Set(); // 默认显示全部负责人
  }
  function saveEvalOwners(set) {
    try { localStorage.setItem(EVAL_OWNERS_STORE_KEY, JSON.stringify([...set])); } catch (e) {}
  }
  // 从「评标日期」(YYYY/M/D 或含时分) 解析日期序号
  function evalDateIdx(s) {
    const m = String(s || '').match(/(\d{4})\/(\d{1,2})\/(\d{1,2})/);
    if (!m) return null;
    return idxFromYMD(Number(m[1]), Number(m[2]), Number(m[3]));
  }

  /* ---------- 工具 ---------- */
  function toast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => toastEl.classList.remove('show'), 1800);
  }

  /* ---------- 标段不足悬浮层 ----------
   * 原生 title 样式不可控。这里自建浮层：hover 带 data-full 的元素（当前为标段数字）时显示清单，
   * 离开元素后延迟隐藏，留出移到浮层的时间。
   */
  const fullTip = document.createElement('div');
  fullTip.className = 'full-tip';
  document.body.appendChild(fullTip);
  let tipHideTimer = null, tipPinned = false;
  function showFullTip(text, anchor) {
    if (!text) return;
    clearTimeout(tipHideTimer);
    fullTip.textContent = text;
    fullTip.classList.add('show');
    // 先显示再量尺寸，定位到锚点上方；限制在窗口内
    const ar = anchor.getBoundingClientRect();
    const tr = fullTip.getBoundingClientRect();
    let left = ar.left;
    left = Math.max(8, Math.min(left, window.innerWidth - tr.width - 8));
    let top = ar.top - tr.height - 8;
    if (top < 8) top = ar.bottom + 8;
    fullTip.style.left = left + 'px';
    fullTip.style.top = top + 'px';
  }
  function hideFullTipSoon() {
    clearTimeout(tipHideTimer);
    tipHideTimer = setTimeout(() => { if (!tipPinned) fullTip.classList.remove('show'); }, 220);
  }
  // 事件委托：标段数字动态渲染，用 document 级委托显示悬浮窗（标段不足清单）
  document.addEventListener('mouseover', (e) => {
    const el = e.target.closest && e.target.closest('[data-full]');
    if (el && !fullTip.contains(el)) {
      tipPinned = false;
      showFullTip(el.getAttribute('data-full'), el);
    }
  });
  document.addEventListener('mouseout', (e) => {
    const el = e.target.closest && e.target.closest('[data-full]');
    if (el && !fullTip.contains(e.relatedTarget)) hideFullTipSoon();
  });
  fullTip.addEventListener('mouseenter', () => { tipPinned = true; clearTimeout(tipHideTimer); });
  fullTip.addEventListener('mouseleave', () => { tipPinned = false; hideFullTipSoon(); });

  /* ---------- 标段不足预警（天数窗口，右键设置可调）----------
   * 规则：距「购买/下载结束时间」剩余不超过 N 天（含已过）且购买家数<3 → 购买不足；
   *      距「投标截止时间」剩余不超过 N 天（含已过）且投标家数<3 → 投标不足。
   * 展示：项目后的标段数字不足时变红，悬浮列出该项目所有不足标段清单(data-full)。
   */
  const WARN_DAYS_STORE_KEY = 'timeline_warn_days_v1';
  const DEFAULT_WARN_DAYS = 2; // 默认 2 天（=48 小时）
  function loadWarnDays() {
    try {
      const raw = localStorage.getItem(WARN_DAYS_STORE_KEY);
      if (raw != null) {
        const n = Number(raw);
        if (Number.isFinite(n) && n > 0) return n;
      }
    } catch (e) {}
    return DEFAULT_WARN_DAYS;
  }
  function saveWarnDays(days) {
    try { localStorage.setItem(WARN_DAYS_STORE_KEY, String(days)); } catch (e) {}
  }
  let warnDays = loadWarnDays();
  function warnMs() { return warnDays * 24 * 60 * 60 * 1000; }
  function fmtWarnDays(d) { return (Number.isInteger(d) ? d : d.toFixed(1)) + '天'; }
  function deadlineMs(s) {
    const m = String(s || '').match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:\s+(\d{1,2}):(\d{2}))?/);
    if (!m) return null;
    return new Date(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0)).getTime();
  }
  // 标段标签简化为纯编号：A标段→A、B标段→B、1标段/标段1→1；无代号时用项目内序号
  function lotLabel(lot, i) {
    const raw = String(lot.n || '').trim();
    let m = raw.match(/^([A-Za-z])\s*标段/);          // A标段 / B标段 → A / B
    if (m) return m[1].toUpperCase();
    m = raw.match(/^(\d+)\s*标段/) || raw.match(/^标段\s*(\d+)/); // 1标段 / 标段1 → 1
    if (m) return String(Number(m[1]));
    return String(i + 1);                              // 无代号：按项目内顺序 1、2、3
  }
  // 排序键：数字编号在前（按数值），字母编号在后（按字母），即「123、ABC」
  function lotSortKey(label) {
    if (/^\d+$/.test(label)) return [0, Number(label)];
    if (/^[A-Za-z]$/.test(label)) return [1, label.toUpperCase().charCodeAt(0)];
    return [2, label];
  }
  // 返回 { flagged, lines }：flagged=该项目是否有标段触发不足；lines=悬浮窗明细（按 123、ABC 排序）
  function projectWarnInfo(proj) {
    const items = [];
    let flagged = false;
    (proj.lots || []).forEach((lot, i) => {
      const issues = [];
      const buy = Number(lot.buy || 0) || 0;
      const bid = Number(lot.bid || 0) || 0;
      const bt = deadlineMs(lot.buyEnd);
      const dt = deadlineMs(lot.bidEnd);
      if (bt !== null && bt - Date.now() <= warnMs() && buy < 3)
        issues.push('购买仅' + buy + '家 · 结束' + String(lot.buyEnd).trim());
      if (dt !== null && dt - Date.now() <= warnMs() && bid < 3)
        issues.push('投标仅' + bid + '家 · 截止' + String(lot.bidEnd).trim());
      if (issues.length) {
        flagged = true;
        items.push({ label: lotLabel(lot, i), issues });
      }
    });
    items.sort((a, b) => {
      const ka = lotSortKey(a.label), kb = lotSortKey(b.label);
      return ka[0] - kb[0] || ka[1] - kb[1];
    });
    return { flagged, lines: items.map(x => x.label + '：' + x.issues.join('；')) };
  }
  // 项目各标段递交家数取最大值（用于标段数字点击切换展示）
  function submitMax(proj) {
    return (proj.lots || []).reduce((max, lot) => Math.max(max, Number(lot.submit) || 0), 0);
  }

  /* ---------- 标段数字点击切换：标段数量 ⇄ 递交家数 ----------
   * 全局切换（影响所有卡片）。只改数字与提示文本，不重建 DOM，
   * 从而保持卡片展开状态、滚动位置与筛选不变。
   */
  function applySubmitView() {
    document.querySelectorAll('[data-toggle-submit]').forEach((el) => {
      const lots = el.getAttribute('data-lots');
      const sub = el.getAttribute('data-submit');
      el.textContent = showSubmit ? sub : lots;
      el.title = showSubmit
        ? '递交家数 ' + sub + ' · 点击查看标段数'
        : lots + '个标段 · 点击看递交家数';
    });
  }
  // 阶段打钩圆圈：点一次推进卡片到下一阶段（阻止冒泡，避免触发展开）
  timeline.addEventListener('click', (e) => {
    const chk = e.target.closest && e.target.closest('.stage-check');
    if (!chk || !timeline.contains(chk)) return;
    e.stopPropagation();
    e.preventDefault();
    advanceStage(chk);
  }, true); // 捕获阶段，先于卡片展开的冒泡监听
  // 卡片展开：事件委托到 timeline，避免每次 render 后逐个绑定监听器
  timeline.addEventListener('click', (e) => {
    const btn = e.target.closest && e.target.closest('.card');
    if (!btn || !timeline.contains(btn)) return;
    const wrap = btn.closest('.card-wrap');
    if (!wrap) return;
    const open = wrap.classList.toggle('open');
    btn.setAttribute('aria-expanded', String(open));
    scheduleTicks();
  });

  /* ---------- 阶段切换动画（移植自 vanish-lab：尘埃消散 / 像素爆散）----------
   * 主程序卡片是 DOM（纯色背景+文字+图标），不是位图，不能照搬 lab 的 background-image 切片。
   * 方案：把卡片 cloneNode 切成网格瓦片，每片只露出对应区域，于是文字/图标/色条一起飞散。
   * 全部用 Web Animations API，无外部依赖；尊重 prefers-reduced-motion（直接跳过动画）。
   */
  var reduceFx = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // 把目标元素克隆并切成 tile 大小的网格瓦片，返回 {layer, tiles}
  function makeShards(target, tile) {
    var rect = target.getBoundingClientRect();
    var cols = Math.max(1, Math.ceil(rect.width / tile));
    var rows = Math.max(1, Math.ceil(rect.height / tile));
    var tw = rect.width / cols, th = rect.height / rows;
    var layer = document.createElement('div');
    layer.className = 'fx-layer';
    layer.style.cssText = 'position:fixed;left:' + rect.left + 'px;top:' + rect.top + 'px;width:' + rect.width + 'px;height:' + rect.height + 'px;z-index:90;pointer-events:none;';
    var tiles = [];
    for (var r = 0; r < rows; r++) {
      for (var c = 0; c < cols; c++) {
        var shard = document.createElement('div');
        shard.style.cssText = 'position:absolute;left:' + (c * tw) + 'px;top:' + (r * th) + 'px;width:' + tw + 'px;height:' + th + 'px;overflow:hidden;';
        // 每片放一份卡片克隆，用负偏移露出对应网格区域
        var clone = target.cloneNode(true);
        clone.classList.remove('is-gone', 'filtered-out');
        clone.style.cssText = 'position:absolute;left:' + (-c * tw) + 'px;top:' + (-r * th) + 'px;width:' + rect.width + 'px;height:' + rect.height + 'px;margin:0;transform:none;box-shadow:none;pointer-events:none;';
        shard.appendChild(clone);
        layer.appendChild(shard);
        tiles.push({ el: shard, r: r, c: c, cx: c * tw + tw / 2, cy: r * th + th / 2 });
      }
    }
    document.body.appendChild(layer);
    return { layer: layer, tiles: tiles, rect: rect };
  }

  // 尘埃消散：每片沿随机方向飘散+旋转+缩小淡出（沿对角线波浪错峰）
  function fxDust(target) {
    if (reduceFx) return 0;
    var g = makeShards(target, 14);
    g.tiles.forEach(function (t) {
      var dx = (Math.random() - .5) * 150, dy = -25 - Math.random() * 100, rot = (Math.random() - .5) * 200;
      t.el.animate([
        { transform: 'translate(0,0) rotate(0deg)', opacity: 1 },
        { transform: 'translate(' + dx + 'px,' + dy + 'px) rotate(' + rot + 'deg) scale(.35)', opacity: 0 }
      ], { duration: 640, delay: (t.r + t.c) * 9, easing: 'cubic-bezier(.2,.7,.3,1)', fill: 'forwards' });
    });
    setTimeout(function () { g.layer.remove(); }, 1200);
    return 640;
  }

  // 像素爆散：从点击点炸开，翻转、坠落、淡出
  function fxBurst(target, origin) {
    if (reduceFx) return 0;
    var g = makeShards(target, 12);
    var ox = origin ? origin.x - g.rect.left : g.rect.width / 2;
    var oy = origin ? origin.y - g.rect.top : g.rect.height / 2;
    g.tiles.forEach(function (t) {
      var ang = Math.atan2(t.cy - oy, t.cx - ox);
      var dist = 110 + Math.random() * 170;
      var dx = Math.cos(ang) * dist, dy = Math.sin(ang) * dist + 70, rot = (Math.random() - .5) * 720;
      t.el.animate([
        { transform: 'translate(0,0) rotate(0deg)', opacity: 1, offset: 0 },
        { transform: 'translate(' + (dx * .5) + 'px,' + (dy * .35) + 'px) rotate(' + (rot * .5) + 'deg)', opacity: 1, offset: .4 },
        { transform: 'translate(' + dx + 'px,' + dy + 'px) rotate(' + rot + 'deg) scale(.3)', opacity: 0, offset: 1 }
      ], { duration: 820, delay: Math.random() * 70, easing: 'cubic-bezier(.15,.6,.3,1)', fill: 'forwards' });
    });
    setTimeout(function () { g.layer.remove(); }, 1050);
    return 820;
  }

  /* ---------- 阶段推进：打钩圆圈 ---------- */
  function advanceStage(checkEl) {
    const key = checkEl.getAttribute('data-stage-key');
    if (!key) return;
    const parts = key.split('|');
    const idx = Number(parts[0]);
    const baseKind = parts.slice(1).join('|');
    const base = STAGE_CHAIN.indexOf(baseKind);
    if (base < 0) return; // 未知 kind 不参与
    const off = (cardStageOffset.get(key) || 0) + 1;
    cardStageOffset.set(key, off);
    const displayKind = displayKindFor(idx, baseKind);
    const wrap = checkEl.closest('.card-wrap');
    if (!wrap) { applyFilter(true); return; }

    if (displayKind === null) {
      // 最终「消失」：像素爆散。先按当前外观生成瓦片，再从点击点炸开
      var origin = { x: checkEl.getBoundingClientRect().left + 7, y: checkEl.getBoundingClientRect().top + 7 };
      fxBurst(wrap, origin);
      wrap.remove();
      toast('卡片已消失（右键「重置卡片进度」可恢复）');
    } else {
      // 阶段切换：先按旧外观生成尘埃瓦片，再更新 DOM 到新阶段，瓦片飞散、新外观显现
      var hasFx = !reduceFx;
      if (hasFx) fxDust(wrap);
      wrap.setAttribute('data-kind', displayKind);
      const icon = wrap.querySelector('.card-icon');
      if (icon) icon.innerHTML = ICONS[displayKind] || '';
      const title = wrap.querySelector('.card-title');
      if (title) { title.textContent = displayKind; title.setAttribute('data-kind', displayKind); }
      // 动画期间让真实卡片先淡出再显现，避免与飞散的瓦片重影
      if (hasFx) {
        wrap.style.opacity = '0';
        requestAnimationFrame(function () {
          requestAnimationFrame(function () {
            wrap.style.transition = 'opacity .35s ease';
            wrap.style.opacity = '1';
            setTimeout(function () { wrap.style.transition = ''; }, 400);
          });
        });
      }
      toast('已推进到：' + displayKind);
    }
    // 只更新样式与筛选，保持滚动位置（不 centerToday）
    applyFilter(true);
  }
  document.addEventListener('click', (e) => {
    const el = e.target.closest && e.target.closest('[data-toggle-submit]');
    if (!el) return;
    e.stopPropagation();
    showSubmit = !showSubmit;
    fullTip.classList.remove('show');
    applySubmitView();
    toast(showSubmit ? '已切换为递交家数' : '已切换为标段数量');
  });

  /* ---------- 单击复制（负责人/电话/项目名）----------
   * 带 data-copy 的元素单击即写入系统剪贴板并 toast 提示。
   * 拖选文字复制已移除：复制统一走单击，不判断选区。
   */
  document.addEventListener('click', (e) => {
    const el = e.target.closest && e.target.closest('[data-copy]');
    if (!el) return;
    const text = el.getAttribute('data-copy');
    if (!text) return;
    if (window.desktopAPI && window.desktopAPI.copyText) window.desktopAPI.copyText(text);
    toast('已复制：' + text);
  });

  /* ---------- 连续日期轴（需求2）----------
   * 原实现只渲染有事件的稀疏日期，首尾即边界，卡片无法滚出视野。
   * 这里生成「连续日期轴」：从最早事件往前 LEAD 天到最晚事件往后 TAIL 天，
   * 每天一个 item（有事件的带卡片、无事件的为空白日），滚动范围因此足够大，
   * 可以把卡片完全滚出视野；同时每天都能标记周末/节假日/月份。
   */
  const LEAD_DAYS = 30, TAIL_DAYS = 35;
  function buildAxis() {
    const evs = events.map((ev) => {
      const idx = idxFromYMD(Number(ev.y), Number(ev.m), Number(ev.d));
      return Object.assign({}, ev, { idx });
    }).filter((e) => !isNaN(e.idx));
    const todayIdx = getTodayIdx();
    const allIdx = evs.map((e) => e.idx).concat([todayIdx]);
    const minIdx = Math.min.apply(null, allIdx), maxIdx = Math.max.apply(null, allIdx);
    const start = minIdx - LEAD_DAYS, end = maxIdx + TAIL_DAYS;
    const byIdx = Object.create(null);
    evs.forEach((e) => {
      const prev = byIdx[e.idx];
      if (!prev) { byIdx[e.idx] = e; return; }
      // 同一天来自不同数据源（CSV 台账 / 评标表格）：直接并列放下这些卡片，
      // 不覆盖、也不去重合并——有几个事件就显示几个卡片。
      // concat 返回新数组，不会污染原始 events 的 cards 引用。
      prev.cards = (prev.cards || []).concat(e.cards || []);
    });
    const axis = [];
    for (let i = start; i <= end; i++) {
      if (byIdx[i]) { axis.push(byIdx[i]); continue; }
      const side = i < todayIdx ? 'past' : (i === todayIdx ? 'today' : 'future');
      axis.push({ idx: i, d: i, blank: true, side, cards: [] });
    }
    return { axis, todayIdx, anchors: allIdx };
  }

  /* ---------- 渲染节点 ---------- */
  function render() {
    timeline.innerHTML = '';
    // 关联弧线覆盖层：跟随 timeline 内容滚动，pointer-events:none 不影响交互
    const arcLayer = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    arcLayer.id = 'linkArcLayer';
    arcLayer.setAttribute('class', 'link-arc-layer');
    timeline.appendChild(arcLayer);
    const built = buildAxis();
    const todayKey = keyFromIdx(built.todayIdx);
    built.axis.forEach((ev) => {
      const item = document.createElement('div');
      item.className = 'item' + (ev.side === 'today' ? ' today' : '') + (ev.blank ? ' blank' : '');
      // 周末/法定放假日标记（红色日期模式用；调休上班日不算休息日）
      const hol = holidayOf(ev.idx);
      if (hol && hol.off) item.classList.add('is-holiday');
      item.dataset.day = ev.idx;
      item.dataset.kinds = ev.cards.map((c) => c.kind).join('|');
      if (ev.cards.length) item.dataset.kind = ev.cards[0].kind;
      // 空白日离最近项目越远越透明：上下没有具体项目的远端日期自动淡出
      if (ev.blank) {
        const dist = Math.min.apply(null, built.anchors.map((i) => Math.abs(i - ev.idx)));
        const op = Math.max(0.08, 1 - Math.max(0, dist - 2) * 0.18);
        item.style.setProperty('--far-op', op.toFixed(2));
        item.dataset.dist = String(dist);
      }

      const t = ymdFromIdx(ev.idx);
      const dowText = dowFromIdx(ev.idx);
      // 月初显示月份分隔标签（跨月时明确年月）
      const monthHtml = (t.d === 1) ? `<div class="month-sep">${t.y}年${t.m}月</div>` : '';
      // 节假日标记仅今天显示（由 today-box 承载），事件卡与空白日不再显示
      // 轴线节点改为空心圆圈，日期直接写在圆圈里
      const dateHtml = `${monthHtml}<div class="node"><span class="dot" title="${t.y}年${t.m}月${t.d}日 ${dowText}">${t.d}</span></div>`;

      const cardsHtml = ev.cards.map((card) => {
        // 阶段推进：取该卡片当前显示阶段；已推进到「消失」则不再渲染
        const stageKey = cardStageKey(ev.idx, card.kind);
        const displayKind = displayKindFor(ev.idx, card.kind);
        if (displayKind === null) return '';
        // 圆圈：点一次推进一阶段；评标卡片同样支持打钩切换外观
        const checkHtml = `<span class="stage-check" data-stage-key="${stageKey}" title="点一下推进到下一阶段" role="button" aria-label="推进阶段"></span>`;
        // 评标卡片：项目名 / 评标日期 / 评标室；多负责人时显示负责人
        // 内容仍按原始 kind 渲染（阶段推进只改外观），故这里判断 card.kind 不变
        if (card.kind === '评标') {
          const itemsHtml = (card.evalItems || []).map((it) => {
            const fullName = String(it.project || '').trim();
            const shownName = simplifyText(fullName);
            const owner = String(it.owner || '').trim();
            const ownerHtml = card.showOwner && owner
              ? `<span class="eval-owner">负责人：<b>${esc(owner)}</b></span>` : '';
            const room = String(it.evalRoom || '').trim();
            const roomHtml = room ? `<span class="eval-room">评标室：<b>${esc(room)}</b></span>` : '';
            return `<div class="eval-item">
              <div class="eval-proj" data-copy="${esc(fullName)}" title="点击复制项目名">${esc(shownName)}</div>
              <div class="eval-meta"><span class="eval-date">评标：<b>${esc(it.evalDate)}</b></span>${roomHtml}${ownerHtml}</div>
            </div>`;
          }).join('');
          return `<div class="card-wrap" data-kind="${displayKind}">
            <button class="card" aria-expanded="false">
              <span class="card-icon">${ICONS[displayKind] || ''}</span>
              <span class="card-title" data-kind="${displayKind}">${displayKind}</span>
              <span class="count">${(card.evalItems || []).length}</span>
              <span class="card-dow">${dowText}</span>
              ${checkHtml}
            </button>
            <div class="detail"><div class="detail-inner">${itemsHtml}</div></div>
          </div>`;
        }
        const isDone = card.kind === '已完成';
        // 待发送 / 已完成 卡片：展示 75 列新增的中标人 + 建议代理费
        const showAward = card.kind === '中标通知书待发送' || card.kind === '已完成';
        // 同一标签（卡片）内负责人重复时，负责人和电话都只保留最后一个项目显示，不做额外标记，按原顺序排列
        const ownerOf = (pk) => String((P[pk] || {}).owner || '').trim();
        const owners = card.projects.map(ownerOf);
        const ownerCount = Object.create(null);
        const ownerLast = Object.create(null);
        owners.forEach((o, i) => {
          if (!o) return;
          ownerCount[o] = (ownerCount[o] || 0) + 1;
          ownerLast[o] = i;
        });
        const projBlocks = card.projects.map((pk, pi) => {
          const proj = P[pk] || { name: pk, lots: [] };
          const fullName = proj.name;
          const shownName = simplifyText(fullName);
          const owner = ownerOf(pk);
          const dupOwner = !isDone && owner && ownerCount[owner] > 1;
          const keepContact = !dupOwner || ownerLast[owner] === pi;
          // 非"已完成"卡片：显示采购负责人 + 联系方式，均支持单击复制
          let contactHtml = '';
          if (!isDone) {
            const tel = proj.tel || '';
            const ownerHtml = (owner && keepContact)
              ? `<span class="copy-item" data-copy="${esc(owner)}">负责人：<b>${esc(owner)}</b></span>` : '';
            const telHtml = (tel && keepContact)
              ? `<span class="copy-item" data-copy="${esc(tel)}">电话：<b>${esc(tel)}</b></span>` : '';
            if (ownerHtml || telHtml) contactHtml = `<div class="contact-line">${ownerHtml}${telHtml}</div>`;
          }
          // 中标人 + 建议代理费：只对 待发送 / 已完成 卡片显示
          let awardHtml = '';
          if (showAward && proj.lots && proj.lots.length) {
            const rows = [];
            proj.lots.forEach((l) => {
              if (!l.award || !Array.isArray(l.award.awards)) return;
              l.award.awards.forEach((a) => {
                const name = String(a.name || '').trim();
                const fee = Number(a.fee);
                if (!name && !Number.isFinite(fee)) return;
                rows.push(`<div class="award-row"><span class="award-name copy-item" data-copy="${esc(name)}" title="点击复制中标人">中标人：<b>${esc(name || '—')}</b></span><span class="award-base" title="代理费按该中标金额计算">中标金额：<b>¥${fmtMoney(a.amount)}</b></span><span class="award-fee copy-item" data-copy="${esc(fmtMoney(fee))}" title="点击复制代理费金额">建议代理费：<b>¥${fmtMoney(fee)}</b></span></div>`);
              });
            });
            if (rows.length) awardHtml = `<div class="award-block">${rows.join('')}</div>`;
          }
          const warn = projectWarnInfo(proj);
          // 悬浮层从「项目名」移到「标段数字」：项目名不再挂 data-full；
          // 标段数字不足时变红，悬浮显示该项目所有不足标段清单。
          const lotCls = 'lot-count' + (warn.flagged ? ' warn' : '');
          const lotFull = warn.flagged
            ? esc('⚠ 标段不足（临近截止' + fmtWarnDays(warnDays) + '内）：\n' + warn.lines.join('\n')) : '';
          const lotAttr = warn.flagged ? ` data-full="${lotFull}"` : '';
          const lotCount = proj.lots.length;
          const subMax = submitMax(proj);
          const lotNum = showSubmit ? subMax : lotCount;
          const lotHint = showSubmit ? '递交家数 ' + subMax + ' · 点击查看标段数' : lotCount + '个标段 · 点击看递交家数';
          return `<div class="proj-block"><div class="proj-line"><span class="proj-name copy-item" data-copy="${esc(fullName)}" data-shown="${esc(shownName)}">${shownName}</span><span class="${lotCls}" data-toggle-submit data-lots="${lotCount}" data-submit="${subMax}" title="${esc(lotHint)}"${lotAttr}>${lotNum}</span></div>${contactHtml}${awardHtml}</div>`;
        }).join('');
        return `<div class="card-wrap" data-kind="${displayKind}">
          <button class="card" aria-expanded="false">
            <span class="card-icon">${ICONS[displayKind] || ''}</span>
            <span class="card-title" data-kind="${displayKind}">${displayKind}</span>
            <span class="count">${card.projects.length}</span>
            <span class="card-dow">${dowText}</span>
            ${checkHtml}
          </button>
          <div class="detail"><div class="detail-inner">${projBlocks}</div></div>
        </div>`;
      }).join('');
      // 今天是节假日时，标记直接放在「今天」标签里，不再重复显示
      const todayHoliHtml = (ev.side === 'today' && hol)
        ? `<span class="holi-tag ${hol.off ? 'off' : 'work'}" title="${hol.name}">${hol.off ? '休' : '班'}</span>` : '';
      const todayBox = ev.side === 'today'
        ? `<div class="today-box"><span class="today-badge">今天</span>${todayHoliHtml}<span class="today-date">${todayKey}</span></div>` : '';
      item.innerHTML = dateHtml + `<div class="content">${todayBox}${cardsHtml}</div>`;
      timeline.appendChild(item);
    });

    applyFilter();
    requestAnimationFrame(() => { applyTailEllipsis(); drawLinkArcs(); });
  }

  /* ---------- 筛选 ---------- */
  function relayoutVisible() {
    const nodes = [...timeline.querySelectorAll('.item:not(.filtered-out)')];
    nodes.forEach((item, i) => {
      item.style.minHeight = '';
      // 只显示有标签的日期时，空白日被隐藏，不再按日期差拉出空隙
      if (onlyLabeled || i >= nodes.length - 1) return;
      const gap = parseInt(nodes[i+1].dataset.day,10) - parseInt(item.dataset.day,10);
      if (gap > 1) {
        const total = gap === 2 ? NEAR_GAP*2 : NEAR_GAP*2 + (gap-2)*MID_GAP;
        item.style.minHeight = total + 'px';
      }
    });
  }
  function applyFilter(skipCenter) {
    const isAll = isAllKinds(activeKinds);
    ctxChips.querySelectorAll('.ctx-chip').forEach((c) => {
      const f = c.dataset.filter;
      c.classList.toggle('active', f === 'all' ? isAll : (isAll || activeKinds.has(f)));
    });
    timeline.querySelectorAll('.item').forEach((item) => {
      // 空白日：默认保留（维持连续日期轴与滚动范围）；开启「只显示有标签的日期」后隐藏
      if (item.classList.contains('blank')) {
        item.classList.toggle('filtered-out', onlyLabeled);
        return;
      }
      // 卡片级筛选：同一天有多种卡片时，只显示被勾选的那些（与「今天」处理一致）
      item.classList.remove('filtered-out');
      let anyVisible = false;
      item.querySelectorAll('.card-wrap').forEach((cw) => {
        const k = cw.dataset.kind;
        // 评标卡片有独立的「评标负责人」筛选面板，不参与事件类型 chip 筛选；
        // 否则当类型筛选残留状态不含「评标」时，勾选负责人后评标卡片会被隐藏，看起来像"无法更新出卡片"。
        const visible = k === '评标' ? true : (isAll || activeKinds.has(k));
        cw.classList.toggle('filtered-out', !visible);
        if (visible) anyVisible = true;
      });
      // 「今天」始终保留容器（承载 today-box），其余日期若所有卡片都被筛掉则隐藏整项
      if (!item.classList.contains('today')) {
        item.classList.toggle('filtered-out', !anyVisible);
      }
    });
    relayoutVisible();
    addTicks();
    requestAnimationFrame(() => { if (!skipCenter) centerToday(); updateScrollBtns(); drawLinkArcs(); });
  }
  ctxChips.addEventListener('click', (e) => {
    const chip = e.target.closest('.ctx-chip');
    if (!chip) return;
    const f = chip.dataset.filter;
    if (f === 'all') activeKinds.clear();
    else if (activeKinds.has(f)) activeKinds.delete(f);
    else activeKinds.add(f);
    saveFilterKinds(activeKinds);
    applyFilter();
  });

  /* ---------- 刻度 ---------- */
  function addTicks() {
    timeline.querySelectorAll('.tick').forEach((el) => el.remove());
    // 只显示有标签的日期时不再补刻度，否则会把隐藏的空白日又以刻度形式显示出来
    if (onlyLabeled) return;
    const nodes = [...timeline.querySelectorAll('.item:not(.filtered-out)')];
    for (let i = 0; i < nodes.length - 1; i++) {
      const a = nodes[i], b = nodes[i+1];
      const d1 = parseInt(a.dataset.day,10), d2 = parseInt(b.dataset.day,10);
      const gap = d2 - d1;
      if (gap <= 1) continue;
      const dotA = a.querySelector('.dot'), dotB = b.querySelector('.dot');
      if (!dotA || !dotB) continue;
      const yA = dotA.offsetTop + dotA.offsetHeight/2;
      const yB = dotB.offsetTop + dotB.offsetHeight/2;
      const totalW = 2*NEAR_GAP + (gap-2)*MID_GAP;
      const scale = (yB - yA) / totalW;
      const cumW = (k) => k <= 1 ? NEAR_GAP : (k >= gap ? totalW : NEAR_GAP + (k-1)*MID_GAP);
      for (let k = 1; k < gap; k++) {
        const idx = d1 + k;
        const y = yA + cumW(k)*scale;
        const tick = document.createElement('div');
        tick.className = 'tick';
        tick.style.top = y + 'px';
        const t = ymdFromIdx(idx);
        const w = dowFromIdx(idx);
        const isWk = isWeekend(idx);
        const dowHtml = isWk ? `<span class="tick-dow">${w}</span>` : '';
        const hol = holidayOf(idx);
        if (hol && hol.off) tick.classList.add('is-holiday');
        const holiHtml = hol
          ? `<span class="tick-holi ${hol.off ? 'off' : 'work'}" title="${hol.name}">${hol.off ? '休' : '班'}</span>` : '';
        const monthHtml = (t.d === 1) ? `<span class="tick-month">${t.m}月</span>` : '';
        tick.innerHTML = `<span class="tick-day">${monthHtml}${dowHtml}${holiHtml}${t.d}</span><span class="tick-dot"></span>`;
        timeline.appendChild(tick);
      }
    }
  }
  let tickScheduled = false;
  function scheduleTicks() {
    if (tickScheduled) return;
    tickScheduled = true;
    requestAnimationFrame(() => { tickScheduled = false; addTicks(); updateScrollBtns(); drawLinkArcs(); });
  }

  /* ---------- 开标↔评标 同名项目关联弧线 ----------
   * 当某项目的「开标」卡片与「评标」卡片项目名一致（归一化后）时，
   * 在两个日期节点之间画一条弧线，从上（开标日期）指向下（评标日期）。
   * 用 SVG 覆盖层绝对定位在 timeline 内，随滚动/展开/筛选自动重绘。
   * 右键「关联弧线」开关可关闭（默认开，持久化）。
   */
  function normProjName(s) {
    return String(s || '')
      .replace(/（[^）]*）/g, '')            // 去括号内容，如「（二次）」
      .replace(/\([^)]*\)/g, '')
      .replace(/[\s（）()【】\[\]、,，。.·\-—_:：]/g, '')
      .trim();
  }
  function drawLinkArcs() {
    const layer = document.getElementById('linkArcLayer');
    if (!layer) return;
    // 关闭时只清空已有弧线，不读 scrollWidth/scrollHeight（避免强制布局）
    if (!linkArcsOn) {
      if (layer.childNodes.length) layer.innerHTML = '';
      if (layer.dataset.count) delete layer.dataset.count;
      return;
    }
    layer.innerHTML = '';
    layer.style.width = timeline.scrollWidth + 'px';
    layer.style.height = timeline.scrollHeight + 'px';

    const tr = timeline.getBoundingClientRect();
    const axisRight = document.body.classList.contains('axis-right');
    // 采集当前可见的开标 / 评标项目 → [{ norm, y, x }]
    const opens = [], evals = [];
    timeline.querySelectorAll('.item').forEach((item) => {
      if (item.classList.contains('filtered-out')) return;
      const dot = item.querySelector('.dot');
      if (!dot) return;
      const dr = dot.getBoundingClientRect();
      const x = dr.left + dr.width / 2 - tr.left;
      const y = dr.top + dr.height / 2 - tr.top;
      item.querySelectorAll('.card-wrap[data-kind="开标"]:not(.filtered-out) .proj-name[data-copy]').forEach((el) => {
        const n = normProjName(el.getAttribute('data-copy'));
        if (n) opens.push({ n, x, y });
      });
      item.querySelectorAll('.card-wrap[data-kind="评标"]:not(.filtered-out) .eval-proj[data-copy]').forEach((el) => {
        const n = normProjName(el.getAttribute('data-copy'));
        if (n) evals.push({ n, x, y });
      });
    });
    if (!opens.length || !evals.length) return;

    const NS = 'http://www.w3.org/2000/svg';
    const defs = document.createElementNS(NS, 'defs');
    defs.innerHTML = '<marker id="linkArcArrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#7c3aed"/></marker>';
    layer.appendChild(defs);

    // 按归一化项目名索引评标项 → 把 O(opens×evals) 降为 O(opens+evals)
    const evalByNorm = new Map();
    evals.forEach((e) => {
      if (!evalByNorm.has(e.n)) evalByNorm.set(e.n, []);
      evalByNorm.get(e.n).push(e);
    });
    let drawn = 0;
    const usedEval = new Set();
    opens.forEach((o) => {
      const matches = evalByNorm.get(o.n) || [];
      for (let j = 0; j < matches.length; j++) {
        const e = matches[j];
        const ei = evals.indexOf(e);
        if (usedEval.has(ei) || e.y <= o.y) continue; // 只画从上（开标）指到下（评标）
        const bulge = (axisRight ? -1 : 1) * 46;
        const midY = (o.y + e.y) / 2;
        const path = document.createElementNS(NS, 'path');
        path.setAttribute('class', 'link-arc');
        path.setAttribute('d', `M ${o.x} ${o.y} C ${o.x + bulge} ${midY}, ${e.x + bulge} ${midY}, ${e.x} ${e.y}`);
        path.setAttribute('marker-end', 'url(#linkArcArrow)');
        layer.appendChild(path);
        usedEval.add(ei);
        drawn++;
        break; // 每个开标项只连一条
      }
    });
    layer.dataset.count = String(drawn);
  }

  /* ---------- 滚动 ---------- */
  function updateScrollBtns() {
    const max = viewport.scrollHeight - viewport.clientHeight;
    btnUp.disabled = viewport.scrollTop <= 1;
    btnDown.disabled = viewport.scrollTop >= max - 1;
  }
  function pageScroll(dir) { viewport.scrollBy({ top: dir*viewport.clientHeight*0.7, behavior:'smooth' }); }
  btnUp.addEventListener('click', () => pageScroll(-1));
  btnDown.addEventListener('click', () => pageScroll(1));
  viewport.addEventListener('scroll', updateScrollBtns, { passive: true });
  function centerToday() {
    const today = timeline.querySelector('.item.today');
    if (!today) return;
    const dot = today.querySelector('.dot');
    const y = dot.offsetTop + dot.offsetHeight/2;
    viewport.scrollTop = Math.max(0, y - viewport.clientHeight/2);
    updateScrollBtns();
  }
  // resize 高频（拖动窗口拉伸时逐帧触发）：统一 rAF 节流，每帧最多处理一次
  let resizeRaf = 0;
  window.addEventListener('resize', () => {
    if (resizeRaf) return;
    resizeRaf = requestAnimationFrame(() => {
      resizeRaf = 0;
      scheduleTicks(); applyTailEllipsis(); drawLinkArcs();
    });
  });

  /* ---------- 评标数据 → 事件卡片 ----------
   * 过滤规则：① 硬性只显示今天及以后（不显示今天以前）；② 负责人 ∈ selectedEvalOwners。
   * 同一天多条评标合并为一张「评标」卡片，卡片内逐条显示项目/评标日期/评标室。
   * 是否显示负责人：当卡片内涉及多个不同负责人时显示，只有一个则不显示。
   */
  function evalToEvents() {
    const todayIdx = getTodayIdx();
    const byDay = Object.create(null);
    evalRecords.forEach((r) => {
      const idx = evalDateIdx(r.evalDate);
      if (idx === null) return;
      if (idx < todayIdx) return;                  // 硬性规则：评标不显示今天以前
      const owner = String(r.owner || '').trim();
      // 负责人筛选：空集表示「全部」，全部显示；否则只显示勾选的负责人
      if (selectedEvalOwners.size > 0 && !selectedEvalOwners.has(owner)) return;
      (byDay[idx] || (byDay[idx] = [])).push(r);
    });
    return Object.keys(byDay).map((k) => {
      const idx = Number(k);
      const t = ymdFromIdx(idx);
      const items = byDay[idx];
      const owners = new Set(items.map((r) => String(r.owner || '').trim()).filter(Boolean));
      return {
        y: String(t.y), m: String(t.m), d: String(t.d),
        side: idx < todayIdx ? 'past' : (idx === todayIdx ? 'today' : 'future'),
        cards: [{
          kind: '评标',
          projects: [],
          evalItems: items,
          showOwner: owners.size > 1   // 多个负责人才显示负责人
        }]
      };
    });
  }

  /* ---------- 数据加载 ---------- */
  async function loadData(silent) {
    try {
      const res = await window.desktopAPI.readCsv();
      if (!res || !res.ok) throw new Error(res && res.error || '读取失败');
      let feeCfg = null;
      try { if (window.desktopAPI.getFeeConfig) feeCfg = await window.desktopAPI.getFeeConfig(); } catch (e) {}
      const parsed = CSVParser.csvToData(res.text, getToday(), feeCfg);
      P = parsed.P;
      events = parsed.events.slice();
      // 追加评标事件：优先用「评标源」（本地CSV/腾讯文档，按表头解析），未配置则回退原 evaluation.json
      try {
        let records = null;
        if (window.desktopAPI.readEvalSource) {
          const es = await window.desktopAPI.readEvalSource();
          if (es && es.ok && es.text) {
            records = CSVParser.planToEvalRecords(es.text);
          }
        }
        if (!records) {
          const er = await window.desktopAPI.readEvaluation();
          if (er && er.ok && er.data && Array.isArray(er.data.records)) records = er.data.records;
        }
        if (records) {
          evalRecords = records;
          evalOwners = new Set(evalRecords.map((r) => String(r.owner || '').trim()).filter(Boolean));
          events = events.concat(evalToEvents());
        }
      } catch (e2) { /* 评标数据源缺失时不影响主时间轴 */ }
      render();
      updateEvalOwnerVal();
      if (!silent) toast('CSV 与评标数据已重新载入');
    } catch (err) {
      if (!silent) toast('CSV 读取失败');
    }
  }

  /* ---------- 完整刷新：重载 CSV + 评标 ----------
   * 评标源已配置时：loadData 会实时读取评标源，无需抓固定文档。
   * 评标源未配置时：先抓腾讯文档写 evaluation.json（旧链路），再 loadData。
   */
  async function refreshAll() {
    toast('正在刷新数据…');
    let evalMsg = '';
    try {
      let evalConfigured = false;
      if (window.desktopAPI.getSourceConfig) {
        const c = await window.desktopAPI.getSourceConfig();
        evalConfigured = !!(c && (c.evalLocalPath || c.evalUrl));
      }
      if (!evalConfigured && window.desktopAPI.refreshEvaluation) {
        const r = await window.desktopAPI.refreshEvaluation();
        evalMsg = (r && r.ok) ? '评标数据已更新' : ('评标抓取失败：' + ((r && r.error) || '未知错误') + '（使用本地快照）');
      }
    } catch (e) {
      evalMsg = '评标抓取失败：' + e.message + '（使用本地快照）';
    }
    await loadData();
    if (evalMsg) toast(evalMsg);
  }

  /* ---------- 背景透明度 ---------- */
  function applyBgOpacity(v) {
    const clamped = Math.max(0, Math.min(1, v));
    document.documentElement.style.setProperty('--bg-opacity', String(clamped));
    ctxOpacity.value = String(Math.round(clamped * 100));
    ctxOpacityVal.textContent = Math.round(clamped * 100) + '%';
  }
  ctxOpacity.addEventListener('input', () => {
    applyBgOpacity(Number(ctxOpacity.value)/100);
    saveBgOpacity(Number(ctxOpacity.value)/100);
  });
  // 启动时应用持久化的透明度
  applyBgOpacity(loadBgOpacity());
  if (window.desktopAPI.onBgOpacity) window.desktopAPI.onBgOpacity((v) => applyBgOpacity(v));

  /* ---------- 鼠标穿透 / 窗口置顶 ----------
   * 状态以主进程为准；右键菜单只发「设定目标状态」IPC，由主进程统一应用并回传，
   * 避免之前"只改本地显示、主进程没真正穿透"的 bug。
   */
  let passthrough = false;
  let alwaysOnTop = false; // 默认非置顶，与 main.js 主进程默认值一致
  const ctxTopVal = document.getElementById('ctxTopVal');
  // 穿透开启时隐藏窗口控件（拖动块/拉伸手柄/更早·更晚），仅卡片可交互；
  // 取消穿透只能从任务栏托盘图标菜单操作。
  function applyPassthroughUI() {
    document.body.classList.toggle('passthrough-on', passthrough);
    if (passthrough) {
      hideCtxMenu();
      if (typeof closeSimplifyPanel === 'function') closeSimplifyPanel();
      if (typeof closeSizePanel === 'function') closeSizePanel();
    }
  }
  function togglePassthrough() {
    const want = !passthrough;
    if (window.desktopAPI.setPassthrough) window.desktopAPI.setPassthrough(want);
    // 立即更新本地显示，主进程也会回传确认
    passthrough = want;
    ctxPassVal.textContent = passthrough ? '开' : '关';
    applyPassthroughUI();
    toast(passthrough ? '鼠标穿透已开启（仅卡片可交互，取消请从任务栏图标菜单操作）' : '鼠标穿透已关闭');
  }
  function toggleAlwaysOnTop() {
    const want = !alwaysOnTop;
    if (window.desktopAPI.setAlwaysOnTop) window.desktopAPI.setAlwaysOnTop(want);
    alwaysOnTop = want;
    ctxTopVal.textContent = alwaysOnTop ? '开' : '关';
    toast(alwaysOnTop ? '窗口已置顶' : '已取消置顶（可被其它程序覆盖）');
  }
  // 托盘切换时，主进程下发状态，同步右键菜单显示
  if (window.desktopAPI.onPassthroughChanged) window.desktopAPI.onPassthroughChanged((v) => {
    passthrough = !!v;
    ctxPassVal.textContent = passthrough ? '开' : '关';
    applyPassthroughUI();
  });
  if (window.desktopAPI.onAlwaysOnTopChanged) window.desktopAPI.onAlwaysOnTopChanged((v) => {
    alwaysOnTop = !!v;
    ctxTopVal.textContent = alwaysOnTop ? '开' : '关';
  });

  /* ---------- 只显示有标签的日期 ---------- */
  function toggleOnlyLabeled() {
    setOnlyLabeled(!onlyLabeled);
    toast(onlyLabeled ? '已只显示有标签的日期' : '已恢复连续日期轴');
  }
  // 设定目标状态（设置窗口调用）：更新变量 + UI + 持久化 + 重排
  function setOnlyLabeled(v) {
    onlyLabeled = !!v;
    if (ctxOnlyLabeledVal) ctxOnlyLabeledVal.textContent = onlyLabeled ? '开' : '关';
    saveOnlyLabeled(onlyLabeled);
    applyFilter();
  }

  /* ---------- 时间轴位置：左（默认）⇄ 右（镜像：轴线在右、卡片在左） ---------- */
  const AXIS_SIDE_STORE_KEY = 'timeline_axis_side_v1';
  function loadAxisSide() {
    try { return localStorage.getItem(AXIS_SIDE_STORE_KEY) === 'right' ? 'right' : 'left'; }
    catch (e) { return 'left'; }
  }
  function applyAxisSide(side) {
    const right = side === 'right';
    document.body.classList.toggle('axis-right', right);
    if (ctxAxisSideVal) ctxAxisSideVal.textContent = right ? '右' : '左';
  }
  function toggleAxisSide() {
    const next = document.body.classList.contains('axis-right') ? 'left' : 'right';
    try { localStorage.setItem(AXIS_SIDE_STORE_KEY, next); } catch (e) {}
    applyAxisSide(next);
    requestAnimationFrame(drawLinkArcs); // 镜像后弧线凸出方向需翻转
    toast(next === 'right' ? '时间轴已移到右侧' : '时间轴已回到左侧');
  }

  function updateLinkArcVal() {
    if (ctxLinkArcVal) ctxLinkArcVal.textContent = linkArcsOn ? '开' : '关';
  }
  function toggleLinkArcs() {
    linkArcsOn = !linkArcsOn;
    saveLinkArcs(linkArcsOn);
    updateLinkArcVal();
    drawLinkArcs();
    toast(linkArcsOn ? '已开启关联弧线' : '已关闭关联弧线');
  }

  /* ---------- 自定义窗口尺寸 ---------- */
  async function updateSizeVal() {
    if (!window.desktopAPI.getSize) return;
    try {
      const b = await window.desktopAPI.getSize();
      ctxSizeVal.textContent = `${b.width}×${b.height}`;
    } catch (e) {}
  }
  async function openSizePanel() {
    if (window.desktopAPI.getSize) {
      try {
        const b = await window.desktopAPI.getSize();
        spSizeW.value = b.width;
        spSizeH.value = b.height;
      } catch (e) {}
    }
    sizePanel.classList.add('show');
    spSizeW.focus();
    spSizeW.select();
  }
  function closeSizePanel() { sizePanel.classList.remove('show'); }
  function applyCustomSize() {
    const clamp = (v, min, max, fallback) => {
      const n = Math.round(Number(v));
      return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
    };
    const w = clamp(spSizeW.value, 300, 900, 540);
    const h = clamp(spSizeH.value, 420, 1400, 620);
    if (window.desktopAPI.setSize) window.desktopAPI.setSize(w, h);
    spSizeW.value = w; spSizeH.value = h;
    ctxSizeVal.textContent = `${w}×${h}`;
    closeSizePanel();
    toast(`尺寸已设为 ${w}×${h}`);
  }
  document.getElementById('spSizeClose').addEventListener('click', closeSizePanel);
  document.getElementById('spSizeApply').addEventListener('click', applyCustomSize);
  document.getElementById('spSizeReset').addEventListener('click', () => {
    if (window.desktopAPI.resetSize) window.desktopAPI.resetSize();
    spSizeW.value = 360; spSizeH.value = 620;
    ctxSizeVal.textContent = '360×620';
    closeSizePanel();
    toast('尺寸已重置为 360×620');
  });
  [spSizeW, spSizeH].forEach((inp) => inp.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') applyCustomSize();
  }));
  updateSizeVal();

  /* ---------- 标段不足预警天数设置 ---------- */
  function updateWarnVal() { if (ctxWarnVal) ctxWarnVal.textContent = fmtWarnDays(warnDays); }
  function openWarnPanel() {
    spWarnDays.value = warnDays;
    updateWarnVal();
    warnPanel.classList.add('show');
    spWarnDays.focus();
    spWarnDays.select();
  }
  function closeWarnPanel() { warnPanel.classList.remove('show'); }
  function applyWarnDays() {
    const n = Number(spWarnDays.value);
    const days = Number.isFinite(n) && n > 0 ? Math.max(0.5, Math.min(30, n)) : DEFAULT_WARN_DAYS;
    warnDays = days;
    saveWarnDays(days);
    spWarnDays.value = days;
    updateWarnVal();
    render();
    closeWarnPanel();
    toast('预警窗口已设为 ' + fmtWarnDays(days));
  }
  document.getElementById('spWarnClose').addEventListener('click', closeWarnPanel);
  document.getElementById('spWarnApply').addEventListener('click', applyWarnDays);
  document.getElementById('spWarnReset').addEventListener('click', () => {
    spWarnDays.value = DEFAULT_WARN_DAYS;
    toast('已填回默认 ' + fmtWarnDays(DEFAULT_WARN_DAYS) + '，点「保存并应用」生效');
  });
  spWarnDays.addEventListener('keydown', (e) => { if (e.key === 'Enter') applyWarnDays(); });
  updateWarnVal();

  /* ---------- 评标负责人筛选面板 ---------- */
  function updateEvalOwnerVal() {
    if (!ctxEvalOwnerVal) return;
    const n = selectedEvalOwners.size;
    ctxEvalOwnerVal.textContent = n === 0 ? '全部' : (n === 1 ? [...selectedEvalOwners][0] : n + '人');
  }
  function openEvalPanel() {
    if (!evalPanel) return;
    // 渲染负责人勾选列表
    evalOwnerList.innerHTML = '';
    const allOwners = [...evalOwners].sort((a, b) => a.localeCompare(b, 'zh'));
    const showAll = selectedEvalOwners.size === 0; // 空集 = 全部
    allOwners.forEach((o) => {
      const label = document.createElement('label');
      label.className = 'eval-owner-row';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.value = o;
      cb.checked = showAll || selectedEvalOwners.has(o);
      cb.addEventListener('change', () => {
        if (showAll && !cb.checked) {
          selectedEvalOwners = new Set(allOwners.filter((x) => x !== o));
        } else if (cb.checked) {
          selectedEvalOwners.add(o);
          if (selectedEvalOwners.size >= evalOwners.size) selectedEvalOwners.clear();
        } else {
          selectedEvalOwners.delete(o);
        }
      });
      const span = document.createElement('span');
      span.textContent = o;
      label.appendChild(cb); label.appendChild(span);
      evalOwnerList.appendChild(label);
    });
    evalPanel.classList.add('show');
  }
  function closeEvalPanel() { if (evalPanel) evalPanel.classList.remove('show'); }
  function applyEvalFilter() {
    saveEvalOwners(selectedEvalOwners);
    // 用最新筛选重建评标事件（保留 CSV 事件）
    events = events.filter((e) => !(e.cards && e.cards.length === 1 && e.cards[0].kind === '评标'));
    events = events.concat(evalToEvents());
    updateEvalOwnerVal();
    render();
    closeEvalPanel();
    toast('评标筛选已更新');
  }
  if (evalPanel) {
    const spEvalClose = document.getElementById('spEvalClose');
    const spEvalApply = document.getElementById('spEvalApply');
    const spEvalAll = document.getElementById('spEvalAll');
    const spEvalNone = document.getElementById('spEvalNone');
    const spEvalReset = document.getElementById('spEvalReset');
    if (spEvalClose) spEvalClose.addEventListener('click', closeEvalPanel);
    if (spEvalApply) spEvalApply.addEventListener('click', applyEvalFilter);
    if (spEvalReset) spEvalReset.addEventListener('click', () => {
      // 重置 = 显示全部负责人
      evalOwnerList.querySelectorAll('input[type=checkbox]').forEach((cb) => { cb.checked = true; });
      selectedEvalOwners = new Set([...evalOwners]);
    });
    if (spEvalAll) spEvalAll.addEventListener('click', () => {
      evalOwnerList.querySelectorAll('input[type=checkbox]').forEach((cb) => { cb.checked = true; selectedEvalOwners.add(cb.value); });
    });
    if (spEvalNone) spEvalNone.addEventListener('click', () => {
      evalOwnerList.querySelectorAll('input[type=checkbox]').forEach((cb) => { cb.checked = false; });
      selectedEvalOwners.clear();
    });
  }

  /* ---------- 右键菜单 ---------- */
  function showCtxMenu(x, y) {
    ctxMenu.classList.add('show');
    const r = ctxMenu.getBoundingClientRect();
    const left = Math.max(6, Math.min(x, window.innerWidth - r.width - 6));
    const top = Math.max(6, Math.min(y, window.innerHeight - r.height - 6));
    ctxMenu.style.left = left + 'px';
    ctxMenu.style.top = top + 'px';
    updateSizeVal();
    updateEvalOwnerVal();
    updateLinkArcVal();
  }
  function hideCtxMenu() { ctxMenu.classList.remove('show'); }

  const handleBtn = document.getElementById('handleBtn');
  // 双击拖动块 → 打开独立设置窗口（不再用右键浮层遮挡时间轴）
  // 注意：pointerdown 会启动拖动；这里用 dblclick 事件，浏览器在快速两次点击时触发，
  // 且拖动位移超过阈值时不触发 dblclick，天然避免"拖动误开设置"。
  handleBtn.addEventListener('dblclick', (e) => {
    e.preventDefault();
    hideCtxMenu();
    if (window.desktopAPI.openSettings) window.desktopAPI.openSettings();
  });
  // 右键仅保留浏览器默认行为抑制（不弹菜单）；设置统一在独立窗口
  handleBtn.addEventListener('contextmenu', (e) => { e.preventDefault(); });
  document.addEventListener('mousedown', (e) => {
    if (!ctxMenu.contains(e.target) && e.target !== handleBtn) hideCtxMenu();
  });

  // 菜单操作项
  ctxMenu.addEventListener('click', (e) => {
    const row = e.target.closest('.ctx-row');
    if (!row) return;
    const action = row.dataset.action;
    if (action === 'refresh') { refreshAll(); hideCtxMenu(); }
    else if (action === 'resetstage') {
      cardStageOffset.clear();
      document.querySelectorAll('.fx-layer').forEach(function (n) { n.remove(); }); // 清理飞散中的瓦片
      render();
      hideCtxMenu();
      toast('卡片进度已重置');
    }
    else if (action === 'simplify') { openSimplifyPanel(); hideCtxMenu(); }
    else if (action === 'passthrough') { togglePassthrough(); }
    else if (action === 'ontop') { toggleAlwaysOnTop(); }
    else if (action === 'onlylabeled') { toggleOnlyLabeled(); }
    else if (action === 'axisside') { toggleAxisSide(); }
    else if (action === 'linkarcs') { toggleLinkArcs(); }
    else if (action === 'customsize') { openSizePanel(); hideCtxMenu(); }
    else if (action === 'warnsetting') { openWarnPanel(); hideCtxMenu(); }
    else if (action === 'evalfilter') { openEvalPanel(); hideCtxMenu(); }
    else if (action === 'resetsize') { window.desktopAPI.resetSize(); ctxSizeVal.textContent = '360×620'; hideCtxMenu(); toast('尺寸已重置为 360×620'); }
    else if (action === 'hide') { window.desktopAPI.windowControl('hide'); hideCtxMenu(); }
    else if (action === 'quit') { window.desktopAPI.windowControl('quit'); }
  });

  /* ---------- 文字简化设置面板（需求3）----------
   * 多 tab 分组，每组可增删规则；编辑在临时副本上进行，点「保存并应用」才写回。
   */
  const settingsPanel = document.getElementById('settingsPanel');
  const spTabs = document.getElementById('spTabs');
  const spBody = document.getElementById('spBody');
  let spDraft = null;       // 编辑中的临时副本
  let spActiveTab = 0;      // 当前 tab 索引

  function openSimplifyPanel() {
    spDraft = JSON.parse(JSON.stringify(simplifyData));
    if (!spDraft.tabs.length) spDraft.tabs = [{ name: '默认', rules: [] }];
    spActiveTab = 0;
    renderSpTabs();
    renderSpBody();
    settingsPanel.classList.add('show');
  }
  function closeSimplifyPanel() { settingsPanel.classList.remove('show'); }

  function renderSpTabs() {
    spTabs.innerHTML = '';
    spDraft.tabs.forEach((tab, i) => {
      const btn = document.createElement('button');
      btn.className = 'sp-tab' + (i === spActiveTab ? ' active' : '');
      const label = document.createElement('span');
      label.textContent = tab.name || `分组${i + 1}`;
      const del = document.createElement('span');
      del.className = 'sp-tab-del'; del.textContent = '×'; del.title = '删除此分组';
      del.addEventListener('click', (e) => {
        e.stopPropagation();
        if (spDraft.tabs.length <= 1) { toast('至少保留一个分组'); return; }
        spDraft.tabs.splice(i, 1);
        spActiveTab = Math.max(0, Math.min(spActiveTab, spDraft.tabs.length - 1));
        renderSpTabs(); renderSpBody();
      });
      btn.appendChild(label); btn.appendChild(del);
      btn.addEventListener('click', () => { spActiveTab = i; renderSpTabs(); renderSpBody(); });
      spTabs.appendChild(btn);
    });
    const add = document.createElement('button');
    add.className = 'sp-addtab'; add.textContent = '+ 新建分组';
    add.addEventListener('click', () => {
      const name = '分组' + (spDraft.tabs.length + 1);
      spDraft.tabs.push({ name, rules: [] });
      spActiveTab = spDraft.tabs.length - 1;
      renderSpTabs(); renderSpBody();
    });
    spTabs.appendChild(add);
  }

  function renderSpBody() {
    spBody.innerHTML = '';
    const tab = spDraft.tabs[spActiveTab];
    if (!tab) return;
    const tip = document.createElement('div');
    tip.className = 'sp-tip';
    tip.innerHTML = '分组名：<input class="sp-name-input" value="' + esc(tab.name || '') + '" style="width:140px;font-size:11px;padding:5px 7px;border:1px solid var(--line);border-radius:6px;">　「查找」填原文，「替换为」填新文字（留空=删除）。正则请直接写表达式。';
    spBody.appendChild(tip);
    const nameInput = tip.querySelector('.sp-name-input');
    nameInput.addEventListener('input', () => { tab.name = nameInput.value; const label = spTabs.children[spActiveTab] && spTabs.children[spActiveTab].querySelector('span'); if (label) label.textContent = tab.name || `分组${spActiveTab + 1}`; });

    if (!tab.rules.length) {
      const empty = document.createElement('div');
      empty.className = 'sp-empty'; empty.textContent = '暂无规则，点下方添加';
      spBody.appendChild(empty);
    }
    tab.rules.forEach((rule, ri) => {
      const row = document.createElement('div');
      row.className = 'sp-rule';
      const from = document.createElement('input');
      from.value = rule.from; from.placeholder = '查找（原文）';
      from.addEventListener('input', () => { rule.from = from.value; });
      const arrow = document.createElement('span'); arrow.className = 'sp-arrow'; arrow.textContent = '→';
      const to = document.createElement('input');
      to.value = rule.to; to.placeholder = '替换为（留空=删除）';
      to.addEventListener('input', () => { rule.to = to.value; });
      const del = document.createElement('button');
      del.className = 'sp-del'; del.textContent = '×'; del.title = '删除此规则';
      del.addEventListener('click', () => { tab.rules.splice(ri, 1); renderSpBody(); });
      row.appendChild(from); row.appendChild(arrow); row.appendChild(to); row.appendChild(del);
      spBody.appendChild(row);
    });
    const addRule = document.createElement('button');
    addRule.className = 'sp-addrule'; addRule.textContent = '+ 添加规则';
    addRule.addEventListener('click', () => { tab.rules.push({ from: '', to: '' }); renderSpBody(); const inputs = spBody.querySelectorAll('.sp-rule input'); if (inputs.length) inputs[inputs.length - 2].focus(); });
    spBody.appendChild(addRule);
  }

  document.getElementById('spClose').addEventListener('click', closeSimplifyPanel);
  document.getElementById('spSave').addEventListener('click', () => {
    // 清理空规则
    spDraft.tabs.forEach(t => { t.rules = (t.rules || []).filter(r => r.from); });
    simplifyData = spDraft;
    saveSimplify(simplifyData);
    render();
    closeSimplifyPanel();
    toast('简化规则已保存并应用');
  });
  document.getElementById('spReset').addEventListener('click', () => {
    spDraft = JSON.parse(JSON.stringify(DEFAULT_SIMPLIFY));
    spActiveTab = 0; renderSpTabs(); renderSpBody();
    toast('已恢复默认规则，点「保存并应用」生效');
  });

  /* ---------- 把手拖动窗口（Pointer Events + rAF 节流 + 累计位移） ----------
   * 统一用 Pointer Events，避免 mouse/pointer 事件混用导致 pointerId/buttons 不可靠。
   * 关键修复：
   *  1) 松手/取消/失焦/离开窗口都要结束拖动，杜绝"松手后窗口还在跟手"的粘滞 bug；
   *  2) 位移用 e.screenX/Y（屏幕坐标），不受窗口移动导致的 client 坐标漂移影响；
   *  3) pointer capture 保证鼠标移出把手区域仍能收到 move/up。
   */
  let dragging = false, startX = 0, startY = 0, rafPending = false;
  let latestDx = 0, latestDy = 0;
  // 每个动画帧最多发一次 IPC，避免高频事件把 IPC 队列打满
  function flushDrag() {
    rafPending = false;
    if (!dragging) return;
    window.desktopAPI.dragMove(latestDx, latestDy);
  }
  handleBtn.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return; // 仅左键拖动
    dragging = true;
    startX = e.screenX; startY = e.screenY;
    latestDx = 0; latestDy = 0;
    hideCtxMenu();
    // 拖动期间关闭毛玻璃模糊（blur 在透明窗移动时每帧重采样，是卡顿主因）
    document.body.classList.add('dragging');
    window.desktopAPI.dragStart();
    try { handleBtn.setPointerCapture(e.pointerId); } catch (_) {}
    e.preventDefault();
  });
  handleBtn.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    latestDx = e.screenX - startX;
    latestDy = e.screenY - startY;
    if (!rafPending) {
      rafPending = true;
      requestAnimationFrame(flushDrag);
    }
  });
  function endDrag() {
    if (!dragging) return;
    dragging = false;
    document.body.classList.remove('dragging');
    window.desktopAPI.dragEnd();
  }
  handleBtn.addEventListener('pointerup', endDrag);
  handleBtn.addEventListener('pointercancel', endDrag);
  handleBtn.addEventListener('lostpointercapture', endDrag);
  // 失焦兜底：拖动中切到别的窗口，回来不会出现"粘手"
  window.addEventListener('blur', endDrag);

  /* ---------- 右下角拉伸手柄（Pointer Events + rAF 节流） ---------- */
  const resizeHandle = document.getElementById('resizeHandle');
  let resizing = false, resizeStartX = 0, resizeStartY = 0, resizeRafPending = false;
  let resizeDw = 0, resizeDh = 0;
  function flushResize() {
    resizeRafPending = false;
    if (!resizing) return;
    window.desktopAPI.resizeMove(resizeDw, resizeDh);
  }
  resizeHandle.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    resizing = true;
    resizeStartX = e.screenX; resizeStartY = e.screenY;
    resizeDw = 0; resizeDh = 0;
    hideCtxMenu();
    // 拉伸时同样关闭毛玻璃，避免每帧重采样背景
    document.body.classList.add('dragging', 'resizing');
    window.desktopAPI.resizeStart();
    try { resizeHandle.setPointerCapture(e.pointerId); } catch (_) {}
    e.preventDefault();
  });
  resizeHandle.addEventListener('pointermove', (e) => {
    if (!resizing) return;
    resizeDw = e.screenX - resizeStartX;
    resizeDh = e.screenY - resizeStartY;
    if (!resizeRafPending) {
      resizeRafPending = true;
      requestAnimationFrame(flushResize);
    }
  });
  function endResize() {
    if (!resizing) return;
    resizing = false;
    document.body.classList.remove('dragging', 'resizing');
    window.desktopAPI.resizeEnd();
  }
  resizeHandle.addEventListener('pointerup', endResize);
  resizeHandle.addEventListener('pointercancel', endResize);
  resizeHandle.addEventListener('lostpointercapture', endResize);
  window.addEventListener('blur', endResize);

  // 智能穿透：报告鼠标是否位于可交互元素上
  // 穿透模式下仅这些交互元素拦截鼠标；其余（背景/日期/轴线/空白日）全部穿透到下层程序
  const interactiveSel = '.card-wrap, .card, .proj-name, .copy-item, .ctx-chip, .ctx-row, .ctx-slider, input, .scroll-btn, .handle, .resize-handle, .ctx-menu, .settings-panel, .full-tip';
  // 只在「交互状态真正变化」时才发 IPC（鼠标在同一元素内移动不重复跨进程），
  // 并用 rAF 合并同一帧内的多次判定。
  let lastInteractive = null;
  let hoverRaf = 0;
  let hoverPending = false;
  document.addEventListener('mousemove', (e) => {
    const el = e.target;
    const interactive = !!(el && el.closest && el.closest(interactiveSel));
    if (interactive === lastInteractive) return;
    lastInteractive = interactive;
    hoverPending = interactive;
    if (hoverRaf) return;
    hoverRaf = requestAnimationFrame(() => {
      hoverRaf = 0;
      window.desktopAPI.hoverInteractive(hoverPending);
    });
  });
  document.addEventListener('mouseleave', () => {
    lastInteractive = false;
    if (hoverRaf) { cancelAnimationFrame(hoverRaf); hoverRaf = 0; }
    window.desktopAPI.hoverInteractive(false);
  });

  /* ---------- 设置窗口改了设置：从共享 localStorage 全量重新读取并应用 ----------
   * 设置窗口写 localStorage 后通过 IPC 通知主窗口；这里重读所有开关，避免两窗口状态漂移。
   * 只重排/重绘，不重新抓数据。
   */
  function syncSettingsFromStore() {
    // 事件筛选
    activeKinds = loadFilterKinds();
    // 只显示有标签的日期
    onlyLabeled = loadOnlyLabeled();
    if (ctxOnlyLabeledVal) ctxOnlyLabeledVal.textContent = onlyLabeled ? '开' : '关';
    // 背景透明度
    applyBgOpacity(loadBgOpacity());
    // 文字简化
    simplifyData = loadSimplify();
    // 预警天数
    warnDays = loadWarnDays();
    if (ctxWarnVal) ctxWarnVal.textContent = fmtWarnDays(warnDays);
    // 关联弧线
    linkArcsOn = loadLinkArcs();
    if (ctxLinkArcVal) ctxLinkArcVal.textContent = linkArcsOn ? '开' : '关';
    // 时间轴位置
    applyAxisSide(loadAxisSide());
    // 日期颜色模式（黑色不跟随卡片 + 周末节假日红色）：只切 body class，不重建 DOM
    applyDateMono(loadDateMono());
    // 隐藏窗口控件（拖动块 + 更早/更晚）
    applyHideControls(loadHideControls());
    // 评标负责人：重建评标事件（去掉旧评标事件再 concat）
    selectedEvalOwners = loadEvalOwners();
    events = events.filter((e) => !(e.cards && e.cards.length === 1 && e.cards[0].kind === '评标'));
    events = events.concat(evalToEvents());
    updateEvalOwnerVal();
    // 重绘
    render();
    requestAnimationFrame(() => { applyTailEllipsis(); drawLinkArcs(); });
  }
  if (window.desktopAPI.onSettingsChanged) {
    window.desktopAPI.onSettingsChanged(() => syncSettingsFromStore());
  }
  // 托盘「重新载入 CSV」/ 设置窗口「刷新数据」触发：重新抓取评标 + 按当前数据源重载 CSV
  if (window.desktopAPI.onReloadCsv) {
    window.desktopAPI.onReloadCsv(() => refreshAll());
  }
  // 主窗口自身通过托盘菜单改穿透/置顶时，同步给可能打开着的设置窗口显示
  // （主进程 broadcast 已同时发给两个窗口；设置窗口自行监听 passthrough-changed / always-on-top-changed）

  // 启动加载
  applyAxisSide(loadAxisSide());
  applyDateMono(loadDateMono());
  applyHideControls(loadHideControls());
  updateLinkArcVal();
  loadData();

  // 跨零点自动跟随「今天」：每分钟检查系统日期是否变化。
  // 桌面悬浮窗可能常驻多日，日期变化后静默重载数据，让今天标签/锚点/评标过滤都跟随新的一天。
  let lastDayKey = (function () { const t = getToday(); return `${t.y}-${t.m}-${t.d}`; })();
  setInterval(() => {
    const t = getToday();
    const key = `${t.y}-${t.m}-${t.d}`;
    if (key === lastDayKey) return;
    lastDayKey = key;
    loadData(true);
  }, 60 * 1000);
})();
