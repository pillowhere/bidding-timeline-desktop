/**
 * 独立设置窗口渲染逻辑。
 * 与主窗口共享同一 localStorage（file:// 同源），所有改动写入后通过 IPC 通知主窗口重新读取。
 * 主进程开关（穿透/置顶）走 IPC：get-toggles 读取，set-passthrough / set-always-on-top 写入。
 */
(function () {
  'use strict';

  /* 与主窗口完全一致的 localStorage keys */
  const K = {
    filter: 'timeline_filter_kinds_v1',
    onlyLabeled: 'timeline_only_labeled_v1',
    opacity: 'timeline_bg_opacity_v1',
    warn: 'timeline_warn_days_v1',
    evalOwners: 'timeline_eval_owners_v1',
    linkArcs: 'timeline_link_arcs_v1',
    axisSide: 'timeline_axis_side_v1',
    dateMono: 'timeline_date_mono_v1',
    hideControls: 'timeline_hide_controls_v1',
    simplify: 'timeline_simplify_v1'
  };
  const DEFAULT_WARN_DAYS = 2;
  const DEFAULT_SIMPLIFY = {
    tabs: [{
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
    }]
  };

  function lsGet(key) { try { return localStorage.getItem(key); } catch (e) { return null; } }
  function lsSet(key, val) { try { localStorage.setItem(key, val); } catch (e) {} }
  function notify() { if (window.desktopAPI.notifySettingsChanged) window.desktopAPI.notifySettingsChanged(); }
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  const toastEl = document.getElementById('toast');
  function toast(msg) {
    toastEl.textContent = msg; toastEl.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => toastEl.classList.remove('show'), 1600);
  }

  /* ---------- 事件筛选 ---------- */
  // 六种事件卡片：默认全部开启。空集为旧版「全部」语义，兼容老用户已有存储。
  const ALL_KINDS = ['开标', '候选人公示到期', '中标通知书待发送', '已完成', '文件编制', '评标'];
  function isAllKinds(set) { return set.size === 0 || ALL_KINDS.every((k) => set.has(k)); }
  const filterChips = document.getElementById('filterChips');
  function loadFilterKinds() {
    try {
      const raw = lsGet(K.filter);
      if (raw) {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr)) return arr.length === 0 ? new Set(ALL_KINDS) : new Set(arr);
      }
    } catch (e) {}
    return new Set(ALL_KINDS); // 默认开启所有卡片
  }
  let activeKinds = loadFilterKinds();
  function renderFilter() {
    const isAll = isAllKinds(activeKinds);
    filterChips.querySelectorAll('.chip').forEach((c) => {
      const f = c.dataset.filter;
      c.classList.toggle('active', f === 'all' ? isAll : (isAll || activeKinds.has(f)));
    });
  }
  filterChips.addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    const f = chip.dataset.filter;
    if (f === 'all') activeKinds.clear();
    else if (activeKinds.has(f)) activeKinds.delete(f);
    else activeKinds.add(f);
    lsSet(K.filter, JSON.stringify([...activeKinds]));
    renderFilter(); notify();
  });

  /* ---------- 显示：开关 / 时间轴位置 ---------- */
  function bindToggle(id, get, set) {
    const el = document.getElementById(id);
    el.classList.toggle('on', !!get());
    el.addEventListener('click', () => { set(!get()); el.classList.toggle('on', !!get()); });
    return el;
  }
  function loadOnlyLabeled() {
    const raw = lsGet(K.onlyLabeled);
    return raw === null ? true : raw === '1';
  }
  bindToggle('onlyLabeledToggle', loadOnlyLabeled, (v) => {
    lsSet(K.onlyLabeled, v ? '1' : '0'); notify();
  });

  const axisSeg = document.getElementById('axisSeg');
  function loadAxisSide() { return lsGet(K.axisSide) === 'right' ? 'right' : 'left'; }
  function renderAxis() {
    axisSeg.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.side === loadAxisSide()));
  }
  axisSeg.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    lsSet(K.axisSide, b.dataset.side); renderAxis(); notify();
  });

  function loadLinkArcs() {
    const raw = lsGet(K.linkArcs);
    return raw === null ? false : raw === '1';
  }
  bindToggle('linkArcsToggle', loadLinkArcs, (v) => {
    lsSet(K.linkArcs, v ? '1' : '0'); notify();
  });

  function loadDateMono() {
    const raw = lsGet(K.dateMono);
    return raw === null ? true : raw === '1';
  }
  bindToggle('dateMonoToggle', loadDateMono, (v) => {
    lsSet(K.dateMono, v ? '1' : '0'); notify();
  });

  function loadHideControls() {
    const raw = lsGet(K.hideControls);
    return raw === null ? false : raw === '1';
  }
  bindToggle('hideControlsToggle', loadHideControls, (v) => {
    lsSet(K.hideControls, v ? '1' : '0'); notify();
  });

  /* ---------- 外观：背景透明 ---------- */
  const opacitySlider = document.getElementById('opacitySlider');
  const opacityVal = document.getElementById('opacityVal');
  function loadOpacity() {
    const raw = lsGet(K.opacity);
    if (raw != null) { const n = Number(raw); if (Number.isFinite(n) && n >= 0 && n <= 1) return n; }
    return 0.1;
  }
  function renderOpacity() {
    const pct = Math.round(loadOpacity() * 100);
    opacitySlider.value = String(pct);
    opacityVal.textContent = pct + '%';
  }
  opacitySlider.addEventListener('input', () => {
    const v = Number(opacitySlider.value) / 100;
    opacityVal.textContent = opacitySlider.value + '%';
    lsSet(K.opacity, String(v)); notify();
  });

  /* ---------- 预警天数 ---------- */
  const warnSlider = document.getElementById('warnSlider');
  const warnVal = document.getElementById('warnVal');
  function loadWarn() {
    const raw = lsGet(K.warn);
    if (raw != null) { const n = Number(raw); if (Number.isFinite(n) && n > 0) return n; }
    return DEFAULT_WARN_DAYS;
  }
  function fmtDays(d) { return (Number.isInteger(d) ? d : d.toFixed(1)) + '天'; }
  function renderWarn() {
    warnSlider.value = String(loadWarn());
    warnVal.textContent = fmtDays(loadWarn());
  }
  warnSlider.addEventListener('input', () => {
    const n = Number(warnSlider.value);
    const days = Number.isFinite(n) && n > 0 ? n : DEFAULT_WARN_DAYS;
    warnVal.textContent = fmtDays(days);
    lsSet(K.warn, String(days)); notify();
  });

  /* ---------- 评标负责人 ---------- */
  const ownerList = document.getElementById('ownerList');
  function loadOwners() {
    try {
      const raw = lsGet(K.evalOwners);
      if (raw) { const arr = JSON.parse(raw); if (Array.isArray(arr)) return new Set(arr); }
    } catch (e) {}
    return new Set(); // 默认全部
  }
  let selectedOwners = loadOwners();
  let allOwners = new Set();

  async function loadEvalOwners() {
    allOwners.clear(); // 每次重新读取，避免残留旧负责人
    try {
      let records = null;
      // 与主窗口一致：优先读「评标源」（本地CSV/腾讯文档），按表头解析；未配置再回退 evaluation.json
      try {
        if (window.desktopAPI.readEvalSource) {
          const es = await window.desktopAPI.readEvalSource();
          if (es && es.ok && es.text && window.CSVParser) {
            records = window.CSVParser.planToEvalRecords(es.text);
          }
        }
      } catch (e) {}
      if (!records) {
        const r = await window.desktopAPI.readEvaluation();
        if (r && r.ok && r.data && Array.isArray(r.data.records)) records = r.data.records;
      }
      if (records && Array.isArray(records)) {
        records.forEach((rec) => {
          const o = String(rec.owner || '').trim();
          if (o) allOwners.add(o);
        });
      }
    } catch (e) {}
    renderOwners();
  }
  function renderOwners() {
    ownerList.innerHTML = '';
    const showAll = selectedOwners.size === 0; // 空集 = 全部负责人
    [...allOwners].sort((a, b) => a.localeCompare(b, 'zh')).forEach((o) => {
      const label = document.createElement('label');
      label.className = 'owner-row';
      const cb = document.createElement('input');
      cb.type = 'checkbox'; cb.value = o; cb.checked = showAll || selectedOwners.has(o);
      cb.addEventListener('change', () => {
        // 从「全部」状态取消某人时，把其余所有人写入集合
        if (showAll && !cb.checked) {
          selectedOwners = new Set([...allOwners].filter((x) => x !== o));
        } else if (cb.checked) {
          selectedOwners.add(o);
          if (selectedOwners.size >= allOwners.size) selectedOwners.clear(); // 全选 = 全部
        } else {
          selectedOwners.delete(o);
        }
        renderOwners();
        persistOwners();
      });
      const span = document.createElement('span');
      span.textContent = o;
      label.appendChild(cb); label.appendChild(span);
      ownerList.appendChild(label);
    });
  }
  function persistOwners() {
    lsSet(K.evalOwners, JSON.stringify([...selectedOwners])); notify();
  }
  document.getElementById('ownerAll').addEventListener('click', () => {
    selectedOwners.clear(); // 空集 = 全部
    renderOwners(); persistOwners();
  });
  document.getElementById('ownerNone').addEventListener('click', () => {
    // 「清空」与「全部」等价（空集=显示全部），保持行为一致
    selectedOwners.clear(); renderOwners(); persistOwners();
  });
  /* ---------- 文字简化 ---------- */
  function loadSimplify() {
    try {
      const raw = lsGet(K.simplify);
      if (raw) { const d = JSON.parse(raw); if (d && Array.isArray(d.tabs)) return d; }
    } catch (e) {}
    return JSON.parse(JSON.stringify(DEFAULT_SIMPLIFY));
  }
  let simpData = loadSimplify();
  let simpTab = 0;
  const simpTabs = document.getElementById('simpTabs');
  const simpRules = document.getElementById('simpRules');
  function persistSimplify() { lsSet(K.simplify, JSON.stringify(simpData)); notify(); }
  function renderSimpTabs() {
    simpTabs.innerHTML = '';
    simpData.tabs.forEach((t, i) => {
      const b = document.createElement('button');
      b.className = 'tab' + (i === simpTab ? ' active' : '');
      b.appendChild(document.createTextNode(t.name || ('分组' + (i + 1))));
      const del = document.createElement('span');
      del.className = 'tab-del'; del.textContent = '×'; del.title = '删除分组';
      del.addEventListener('click', (e) => {
        e.stopPropagation();
        if (simpData.tabs.length <= 1) { toast('至少保留一个分组'); return; }
        simpData.tabs.splice(i, 1);
        simpTab = Math.max(0, Math.min(simpTab, simpData.tabs.length - 1));
        renderSimpTabs(); renderSimpRules(); persistSimplify();
      });
      b.appendChild(del);
      b.addEventListener('click', () => { simpTab = i; renderSimpTabs(); renderSimpRules(); });
      simpTabs.appendChild(b);
    });
  }
  function renderSimpRules() {
    simpRules.innerHTML = '';
    const tab = simpData.tabs[simpTab];
    if (!tab) return;
    const nameRow = document.createElement('div');
    nameRow.className = 'rule';
    const nameInput = document.createElement('input');
    nameInput.value = tab.name || ''; nameInput.placeholder = '分组名';
    nameInput.addEventListener('input', () => { tab.name = nameInput.value; renderSimpTabs(); persistSimplify(); });
    nameRow.appendChild(nameInput);
    simpRules.appendChild(nameRow);

    if (!tab.rules.length) {
      const empty = document.createElement('p');
      empty.className = 'hint'; empty.textContent = '暂无规则，点下方「添加规则」。';
      simpRules.appendChild(empty);
    }
    tab.rules.forEach((r, ri) => {
      const row = document.createElement('div');
      row.className = 'rule';
      const from = document.createElement('input');
      from.value = r.from; from.placeholder = '查找（原文）';
      from.addEventListener('input', () => { r.from = from.value; persistSimplify(); });
      const arrow = document.createElement('span'); arrow.className = 'arrow'; arrow.textContent = '→';
      const to = document.createElement('input');
      to.value = r.to; to.placeholder = '替换为（留空=删除）';
      to.addEventListener('input', () => { r.to = to.value; persistSimplify(); });
      const del = document.createElement('button');
      del.className = 'del'; del.textContent = '×'; del.title = '删除规则';
      del.addEventListener('click', () => { tab.rules.splice(ri, 1); renderSimpRules(); persistSimplify(); });
      row.appendChild(from); row.appendChild(arrow); row.appendChild(to); row.appendChild(del);
      simpRules.appendChild(row);
    });
  }
  document.getElementById('simpAddTab').addEventListener('click', () => {
    simpData.tabs.push({ name: '分组' + (simpData.tabs.length + 1), rules: [] });
    simpTab = simpData.tabs.length - 1;
    renderSimpTabs(); renderSimpRules(); persistSimplify();
  });
  document.getElementById('simpAddRule').addEventListener('click', () => {
    simpData.tabs[simpTab].rules.push({ from: '', to: '' });
    renderSimpRules(); persistSimplify();
  });
  document.getElementById('simpReset').addEventListener('click', () => {
    simpData = JSON.parse(JSON.stringify(DEFAULT_SIMPLIFY));
    simpTab = 0; renderSimpTabs(); renderSimpRules(); persistSimplify();
    toast('已恢复默认简化规则');
  });

  /* ---------- 窗口尺寸 ---------- */
  const sizeW = document.getElementById('sizeW');
  const sizeH = document.getElementById('sizeH');
  async function fillSize() {
    try {
      const b = await window.desktopAPI.getSize();
      sizeW.value = b.width; sizeH.value = b.height;
    } catch (e) {}
  }
  document.getElementById('sizeApply').addEventListener('click', () => {
    const clamp = (v, min, max, fb) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fb; };
    const w = clamp(sizeW.value, 300, 900, 360);
    const h = clamp(sizeH.value, 420, 1400, 620);
    window.desktopAPI.setSize(w, h);
    sizeW.value = w; sizeH.value = h;
    toast('尺寸已设为 ' + w + '×' + h);
  });
  document.getElementById('sizeReset').addEventListener('click', () => {
    window.desktopAPI.resetSize();
    sizeW.value = 360; sizeH.value = 620;
    toast('尺寸已重置为 360×620');
  });

  /* ---------- 窗口与数据 ---------- */
  // 主进程开关：用 get-toggles 读真实状态，避免两处状态漂移
  let toggles = { passthrough: false, alwaysOnTop: false, mainVisible: true };
  function applyVisibilityLabel(visible) {
    toggles.mainVisible = !!visible;
    const btn = document.getElementById('visibilityBtn');
    if (btn) btn.textContent = visible ? '隐藏悬浮窗' : '显示悬浮窗';
  }
  async function loadToggles() {
    try {
      if (window.desktopAPI.getToggles) toggles = await window.desktopAPI.getToggles();
    } catch (e) {}
    document.getElementById('passthroughToggle').classList.toggle('on', !!toggles.passthrough);
    document.getElementById('onTopToggle').classList.toggle('on', !!toggles.alwaysOnTop);
    applyVisibilityLabel(toggles.mainVisible !== false);
    // 开机启动：从主进程读取系统登录项真实状态回填
    try {
      if (window.desktopAPI.getPrefs) {
        const prefs = await window.desktopAPI.getPrefs();
        const li = document.getElementById('loginItemToggle');
        if (li) li.classList.toggle('on', !!(prefs && prefs.loginItem));
      }
    } catch (e) {}
  }
  document.getElementById('passthroughToggle').addEventListener('click', () => {
    const el = document.getElementById('passthroughToggle');
    const want = !toggles.passthrough;
    window.desktopAPI.setPassthrough(want);
    // 主进程会广播 passthrough-changed 回填；这里也即时翻转
    toggles.passthrough = want; el.classList.toggle('on', want);
    toast(want ? '已开启鼠标穿透（取消请从托盘图标）' : '已关闭鼠标穿透');
  });
  document.getElementById('onTopToggle').addEventListener('click', () => {
    const el = document.getElementById('onTopToggle');
    const want = !toggles.alwaysOnTop;
    window.desktopAPI.setAlwaysOnTop(want);
    toggles.alwaysOnTop = want; el.classList.toggle('on', want);
    toast(want ? '窗口已置顶' : '已取消置顶');
  });
  const loginToggle = document.getElementById('loginItemToggle');
  if (loginToggle) loginToggle.addEventListener('click', async () => {
    const want = !loginToggle.classList.contains('on');
    let ok = false;
    try {
      if (window.desktopAPI.setLoginItem) {
        const r = await window.desktopAPI.setLoginItem(want);
        ok = !!(r && r.ok);
      }
    } catch (e) {}
    // 以主进程写回的真实结果为准回填，避免系统拒绝时界面状态错误
    loginToggle.classList.toggle('on', ok ? want : !want);
    toast(ok ? (want ? '已开启开机启动' : '已关闭开机启动') : '设置开机启动失败（可能被系统策略拦截）');
  });
  // 托盘切换时同步显示
  if (window.desktopAPI.onPassthroughChanged) window.desktopAPI.onPassthroughChanged((v) => {
    toggles.passthrough = !!v;
    document.getElementById('passthroughToggle').classList.toggle('on', !!v);
  });
  if (window.desktopAPI.onAlwaysOnTopChanged) window.desktopAPI.onAlwaysOnTopChanged((v) => {
    toggles.alwaysOnTop = !!v;
    document.getElementById('onTopToggle').classList.toggle('on', !!v);
  });

  document.getElementById('refreshBtn').addEventListener('click', () => {
    window.desktopAPI.reloadMain(); loadEvalOwners(); toast('正在重新载入数据…');
  });
  document.getElementById('visibilityBtn').addEventListener('click', () => {
    // 主进程会广播 main-visibility-changed 回填文字；这里也即时翻转
    applyVisibilityLabel(!toggles.mainVisible);
    window.desktopAPI.windowControl('toggle-visible');
  });
  // 托盘切换显示/隐藏时同步按钮文字
  if (window.desktopAPI.onMainVisibilityChanged) window.desktopAPI.onMainVisibilityChanged((v) => {
    applyVisibilityLabel(v);
  });
  document.getElementById('quitBtn').addEventListener('click', () => {
    window.desktopAPI.windowControl('quit');
  });
  document.getElementById('closeBtn').addEventListener('click', () => {
    window.desktopAPI.closeSettings();
  });
  // Esc 关闭
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') window.desktopAPI.closeSettings(); });

  /* ---------- 数据来源：开标源 + 评标源（双源独立） ---------- */
  const sourceSeg = document.getElementById('sourceSeg');
  const srcPaneLocal = document.getElementById('srcPaneLocal');
  const srcPaneUrl = document.getElementById('srcPaneUrl');
  const sourceLocalPath = document.getElementById('sourceLocalPath');
  const sourceUrlInput = document.getElementById('sourceUrl');
  const sourceStatus = document.getElementById('sourceStatus');
  const evalSeg = document.getElementById('evalSourceSeg');
  const evalPaneLocal = document.getElementById('evalSrcPaneLocal');
  const evalPaneUrl = document.getElementById('evalSrcPaneUrl');
  const evalLocalPath = document.getElementById('evalSourceLocalPath');
  const evalUrlInput = document.getElementById('evalSourceUrl');
  const evalStatus = document.getElementById('evalSourceStatus');
  let sourceMode = 'local';
  let evalMode = 'local';
  let currentCfg = { mode: 'local', localPath: '', url: '', evalMode: 'local', evalLocalPath: '', evalUrl: '' };

  function renderSeg(seg, paneLocal, paneUrl, mode) {
    seg.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
    paneLocal.classList.toggle('show', mode === 'local');
    paneUrl.classList.toggle('show', mode === 'url');
  }
  function renderSourceMode() { renderSeg(sourceSeg, srcPaneLocal, srcPaneUrl, sourceMode); }
  function renderEvalMode() { renderSeg(evalSeg, evalPaneLocal, evalPaneUrl, evalMode); }
  function describeOpen(cfg) {
    return cfg.mode === 'url'
      ? '当前开标源：网络链接 · ' + (cfg.url || '（未设置，回退内置台账）')
      : '当前开标源：本地文件 · ' + (cfg.localPath || '内置 data/ledger.csv');
  }
  function describeEval(cfg) {
    if (!cfg.evalLocalPath && !cfg.evalUrl) return '当前评标源：未配置（回退内置评标数据 evaluation.json）';
    return cfg.evalMode === 'url'
      ? '当前评标源：网络链接 · ' + (cfg.evalUrl || '')
      : '当前评标源：本地文件 · ' + (cfg.evalLocalPath || '');
  }
  function setStatus(el, text, cls) {
    el.textContent = text;
    el.className = 'src-status' + (cls ? ' ' + cls : '');
  }
  // 从当前输入框收集完整配置（两源一起带，避免互相清空）
  function collectCfg() {
    return {
      mode: sourceMode, localPath: sourceLocalPath.value.trim(), url: sourceUrlInput.value.trim(),
      evalMode: evalMode, evalLocalPath: evalLocalPath.value.trim(), evalUrl: evalUrlInput.value.trim()
    };
  }
  async function loadSource() {
    let cfg = { mode: 'local', localPath: '', url: '', evalMode: 'local', evalLocalPath: '', evalUrl: '' };
    try { if (window.desktopAPI.getSourceConfig) cfg = await window.desktopAPI.getSourceConfig(); } catch (e) {}
    currentCfg = cfg;
    sourceMode = cfg.mode === 'url' ? 'url' : 'local';
    evalMode = cfg.evalMode === 'url' ? 'url' : 'local';
    sourceLocalPath.value = cfg.localPath || '';
    sourceUrlInput.value = cfg.url || '';
    evalLocalPath.value = cfg.evalLocalPath || '';
    evalUrlInput.value = cfg.evalUrl || '';
    renderSourceMode(); renderEvalMode();
    setStatus(sourceStatus, describeOpen(cfg));
    setStatus(evalStatus, describeEval(cfg));
  }
  sourceSeg.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    sourceMode = b.dataset.mode; renderSourceMode();
  });
  evalSeg.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    evalMode = b.dataset.mode; renderEvalMode();
  });
  document.getElementById('sourcePickBtn').addEventListener('click', async () => {
    if (!window.desktopAPI.pickCsvFile) { toast('当前环境不支持文件选择'); return; }
    const p = await window.desktopAPI.pickCsvFile();
    if (p) { sourceLocalPath.value = p; toast('已选择开标源文件'); }
  });
  document.getElementById('evalSourcePickBtn').addEventListener('click', async () => {
    if (!window.desktopAPI.pickCsvFile) { toast('当前环境不支持文件选择'); return; }
    const p = await window.desktopAPI.pickCsvFile();
    if (p) { evalLocalPath.value = p; toast('已选择评标源文件'); }
  });
  document.getElementById('sourceApplyBtn').addEventListener('click', async () => {
    const cfg = collectCfg();
    try {
      await window.desktopAPI.setSourceConfig(cfg);
      setStatus(sourceStatus, describeOpen(cfg), 'ok');
      toast('开标源已保存，正在重新载入…');
      window.desktopAPI.reloadMain();
    } catch (e) { setStatus(sourceStatus, '保存失败：' + e.message, 'err'); }
  });
  document.getElementById('sourceTestBtn').addEventListener('click', async () => {
    const cfg = collectCfg();
    try {
      await window.desktopAPI.setSourceConfig(cfg);
      const r = await window.desktopAPI.testSource('open');
      if (r && r.ok) {
        const fmt = r.format ? ('识别格式：' + r.format.name + '（' + r.format.cols + ' 列） · ') : '';
        setStatus(sourceStatus, '读取成功：' + fmt + r.lines + ' 行 · ' + (r.path || ''), 'ok');
        toast('开标源可用 · ' + (r.format ? r.format.name + ' · ' : '') + r.lines + ' 行');
      } else {
        setStatus(sourceStatus, '读取失败：' + ((r && r.error) || '未知错误'), 'err');
        toast('开标源读取失败');
      }
    } catch (e) { setStatus(sourceStatus, '测试失败：' + e.message, 'err'); }
  });
  document.getElementById('sourceResetBtn').addEventListener('click', async () => {
    const cfg = collectCfg();
    cfg.mode = 'local'; cfg.localPath = ''; cfg.url = '';
    try {
      await window.desktopAPI.setSourceConfig(cfg);
      sourceMode = 'local'; sourceLocalPath.value = ''; sourceUrlInput.value = '';
      renderSourceMode();
      setStatus(sourceStatus, describeOpen(cfg), 'ok');
      toast('开标源已恢复默认，正在重新载入…');
      window.desktopAPI.reloadMain();
    } catch (e) { setStatus(sourceStatus, '恢复失败：' + e.message, 'err'); }
  });
  // 评标源三个按钮
  document.getElementById('evalSourceApplyBtn').addEventListener('click', async () => {
    const cfg = collectCfg();
    try {
      await window.desktopAPI.setSourceConfig(cfg);
      setStatus(evalStatus, describeEval(cfg), 'ok');
      toast('评标源已保存，正在重新载入…');
      window.desktopAPI.reloadMain();
      loadEvalOwners();
    } catch (e) { setStatus(evalStatus, '保存失败：' + e.message, 'err'); }
  });
  document.getElementById('evalSourceTestBtn').addEventListener('click', async () => {
    const cfg = collectCfg();
    try {
      await window.desktopAPI.setSourceConfig(cfg);
      const r = await window.desktopAPI.testSource('eval');
      if (r && r.ok) {
        const fmt = r.format ? ('识别格式：' + r.format.name + '（' + r.format.cols + ' 列） · ') : '';
        setStatus(evalStatus, '读取成功：' + fmt + r.lines + ' 行 · ' + (r.path || ''), 'ok');
        toast('评标源可用 · ' + (r.format ? r.format.name + ' · ' : '') + r.lines + ' 行');
        loadEvalOwners();
      } else {
        setStatus(evalStatus, '读取失败：' + ((r && r.error) || '未知错误'), 'err');
        toast('评标源读取失败');
      }
    } catch (e) { setStatus(evalStatus, '测试失败：' + e.message, 'err'); }
  });
  document.getElementById('evalSourceResetBtn').addEventListener('click', async () => {
    const cfg = collectCfg();
    cfg.evalMode = 'local'; cfg.evalLocalPath = ''; cfg.evalUrl = '';
    try {
      await window.desktopAPI.setSourceConfig(cfg);
      evalMode = 'local'; evalLocalPath.value = ''; evalUrlInput.value = '';
      renderEvalMode();
      setStatus(evalStatus, describeEval(cfg), 'ok');
      toast('评标源已清空（回退内置评标数据），正在重新载入…');
      window.desktopAPI.reloadMain();
      loadEvalOwners();
    } catch (e) { setStatus(evalStatus, '清空失败：' + e.message, 'err'); }
  });

  /* ---------- 在线更新（更新源已内置，无需用户填写） ---------- */
  const updateAutoCheck = document.getElementById('updateAutoCheck');
  const updateStatus = document.getElementById('updateStatus');
  const updateDownloadBtn = document.getElementById('updateDownloadBtn');
  const updateInstallBtn = document.getElementById('updateInstallBtn');
  const updateCheckBtn = document.getElementById('updateCheckBtn');
  const updateProgressWrap = document.getElementById('updateProgressWrap');
  const updateProgress = document.getElementById('updateProgress');
  const updateProgressText = document.getElementById('updateProgressText');
  let updateCfg = { owner: '', repo: '', autoCheck: true, configured: false, currentVersion: '' };

  function setUpdateStatusText(text, kind) {
    updateStatus.textContent = '';
    updateStatus.className = 'src-status' + (kind ? ' ' + kind : '');
  }
  function renderUpdateCfg() {
    updateAutoCheck.classList.toggle('on', !!updateCfg.autoCheck);
    const ver = updateCfg.currentVersion || '—';
    const src = '';
    setUpdateStatusText('当前版本：' + ver + ' · ' + src, updateCfg.configured ? 'ok' : '');
  }
  async function loadUpdateCfg() {
    try {
      updateCfg = await window.desktopAPI.getUpdateConfig() || updateCfg;
      renderUpdateCfg();
      // 回填已有状态（如启动时自动检查已完成）；
      // 未配置更新源时不回填，避免一打开就显示红色报错
      if (updateCfg.configured) {
        const st = await window.desktopAPI.getUpdateStatus();
        if (st) applyUpdateStatus(st);
      }
    } catch (e) { setUpdateStatusText('更新配置读取失败：' + e.message, 'err'); }
  }
  function applyUpdateStatus(st) {
    updateDownloadBtn.style.display = 'none';
    updateInstallBtn.style.display = 'none';
    updateProgressWrap.style.display = 'none';
    const v = st.version ? (' v' + st.version) : '';
    switch (st.status) {
      case 'checking':
        setUpdateStatusText('正在检查更新…', '');
        updateCheckBtn.disabled = true;
        break;
      case 'available':
        setUpdateStatusText('发现新版本' + v + '，可下载' + (st.message ? ' · ' + st.message : ''), 'ok');
        updateCheckBtn.disabled = false;
        updateDownloadBtn.style.display = '';
        break;
      case 'latest':
        setUpdateStatusText('已是最新版本' + v, 'ok');
        updateCheckBtn.disabled = false;
        break;
      case 'downloading':
        setUpdateStatusText('正在下载' + v + '… ' + st.progress + '%', '');
        updateProgressWrap.style.display = '';
        updateProgress.value = st.progress;
        updateProgressText.textContent = '下载中 ' + st.progress + '%';
        updateCheckBtn.disabled = true;
        break;
      case 'downloaded':
        setUpdateStatusText('新版本' + v + '已下载完成，点击安装并重启', 'ok');
        updateInstallBtn.style.display = '';
        updateCheckBtn.disabled = false;
        break;
      case 'error':
        setUpdateStatusText('更新检查失败：' + (st.message || '未知错误'), 'err');
        updateCheckBtn.disabled = false;
        break;
      default:
        updateCheckBtn.disabled = false;
        break;
    }
  }
  if (window.desktopAPI.onUpdateStatus) window.desktopAPI.onUpdateStatus((st) => applyUpdateStatus(st));

  // 自动检查开关：即时切换并保存（仓库信息内置，无需用户填写）
  updateAutoCheck.addEventListener('click', async () => {
    updateAutoCheck.classList.toggle('on');
    try {
      const r = await window.desktopAPI.setUpdateConfig({ owner: updateCfg.owner || '', repo: updateCfg.repo || '', autoCheck: updateAutoCheck.classList.contains('on') });
      updateCfg = r;
      toast(r.autoCheck ? '已开启启动时自动检查' : '已关闭启动时自动检查');
    } catch (e) { toast('保存失败'); }
  });
  updateCheckBtn.addEventListener('click', async () => {
    setUpdateStatusText('正在检查更新…', '');
    updateCheckBtn.disabled = true;
    try {
      const r = await window.desktopAPI.checkUpdates();
      if (r && r.ok === false && r.error) { setUpdateStatusText('检查失败：' + r.error, 'err'); updateCheckBtn.disabled = false; }
    } catch (e) { setUpdateStatusText('检查失败：' + e.message, 'err'); updateCheckBtn.disabled = false; }
  });
  updateDownloadBtn.addEventListener('click', async () => {
    setUpdateStatusText('开始下载更新…', '');
    updateProgressWrap.style.display = '';
    try {
      const r = await window.desktopAPI.downloadUpdate();
      if (r && r.ok === false) { setUpdateStatusText('下载失败：' + r.error, 'err'); updateProgressWrap.style.display = 'none'; }
    } catch (e) { setUpdateStatusText('下载失败：' + e.message, 'err'); }
  });
  updateInstallBtn.addEventListener('click', async () => {
    toast('正在安装更新并重启…');
    try { await window.desktopAPI.quitAndInstall(); } catch (e) { toast('安装失败：' + e.message); }
  });

  /* ---------- 代理费计算 ---------- */
  const FEE_TYPES = ['工程费率', '物资费率', '服务费率'];
  const DEFAULT_FEE_CFG = {
    enabled: true,
    typeMode: 'auto',
    fixedType: '物资费率',
    discountThreshold: 10000000,
    highDiscount: 0.7,
    lowDiscount: 0.6,
    minFee: 0,
    types: {
      '工程费率': [
        { limit: 1000000, rate: 1.00 }, { limit: 5000000, rate: 0.70 },
        { limit: 10000000, rate: 0.55 }, { limit: 50000000, rate: 0.35 },
        { limit: 100000000, rate: 0.20 }, { limit: 1000000000, rate: 0.05 },
        { limit: 'inf', rate: 0.05 }
      ],
      '物资费率': [
        { limit: 1000000, rate: 1.50 }, { limit: 5000000, rate: 1.10 },
        { limit: 10000000, rate: 0.80 }, { limit: 50000000, rate: 0.50 },
        { limit: 100000000, rate: 0.25 }, { limit: 1000000000, rate: 0.05 },
        { limit: 'inf', rate: 0.05 }
      ],
      '服务费率': [
        { limit: 1000000, rate: 1.50 }, { limit: 5000000, rate: 0.80 },
        { limit: 10000000, rate: 0.45 }, { limit: 50000000, rate: 0.25 },
        { limit: 100000000, rate: 0.10 }, { limit: 1000000000, rate: 0.05 },
        { limit: 'inf', rate: 0.05 }
      ]
    }
  };
  const feeEnabledToggle = document.getElementById('feeEnabledToggle');
  const feeTypeModeSeg = document.getElementById('feeTypeModeSeg');
  const feeFixedType = document.getElementById('feeFixedType');
  const feeThreshold = document.getElementById('feeThreshold');
  const feeHighDiscount = document.getElementById('feeHighDiscount');
  const feeLowDiscount = document.getElementById('feeLowDiscount');
  const feeMinFee = document.getElementById('feeMinFee');
  const feeRateTbl = document.getElementById('feeRateTbl');
  const feeStatus = document.getElementById('feeStatus');
  let feeCfg = JSON.parse(JSON.stringify(DEFAULT_FEE_CFG));

  function describeFee(cfg) {
    const mode = cfg.typeMode === 'fixed' ? ('固定 ' + cfg.fixedType) : '按项目类别自动';
    const min = Number(cfg.minFee || 0).toLocaleString('zh-CN');
    const threshold = Number(cfg.discountThreshold || 0).toLocaleString('zh-CN');
    return cfg.enabled
      ? ('当前计算：' + mode + ' · ≥' + threshold + ' 用 ' + cfg.highDiscount + ' 折 / 低于用 ' + cfg.lowDiscount + ' 折 · 最低 ¥' + min)
      : '当前计算：已关闭（不显示建议代理费）';
  }
  function renderFeeRateTable() {
    const tbody = feeRateTbl.querySelector('tbody');
    tbody.innerHTML = '';
    const base = feeCfg.types['工程费率'] || [];
    base.forEach((row, i) => {
      const tr = document.createElement('tr');
      const td0 = document.createElement('td');
      const limitInput = document.createElement('input');
      limitInput.className = 'fee-rate-input limit';
      limitInput.value = String(row.limit);
      limitInput.dataset.i = String(i);
      limitInput.dataset.field = 'limit';
      limitInput.title = '填 inf 表示无上限';
      td0.appendChild(limitInput); tr.appendChild(td0);
      FEE_TYPES.forEach((type) => {
        const td = document.createElement('td');
        td.className = 'num';
        const inp = document.createElement('input');
        inp.className = 'fee-rate-input';
        inp.type = 'number'; inp.step = '0.01'; inp.min = '0';
        inp.value = String((feeCfg.types[type] && feeCfg.types[type][i] && feeCfg.types[type][i].rate) || 0);
        inp.dataset.i = String(i); inp.dataset.type = type;
        td.appendChild(inp); tr.appendChild(td);
      });
      tbody.appendChild(tr);
    });
  }
  function renderFeeCfg() {
    feeEnabledToggle.classList.toggle('on', !!feeCfg.enabled);
    feeTypeModeSeg.querySelectorAll('button').forEach((b) => {
      b.classList.toggle('active', b.dataset.mode === feeCfg.typeMode);
    });
    feeFixedType.value = feeCfg.fixedType;
    feeFixedType.disabled = feeCfg.typeMode !== 'fixed';
    feeThreshold.value = String(feeCfg.discountThreshold);
    feeHighDiscount.value = String(feeCfg.highDiscount);
    feeLowDiscount.value = String(feeCfg.lowDiscount);
    feeMinFee.value = String(feeCfg.minFee);
    renderFeeRateTable();
    setStatus(feeStatus, describeFee(feeCfg), feeCfg.enabled ? 'ok' : '');
  }
  function collectFeeCfg() {
    const cfg = {
      enabled: feeEnabledToggle.classList.contains('on'),
      typeMode: feeCfg.typeMode === 'fixed' ? 'fixed' : 'auto',
      fixedType: feeFixedType.value,
      discountThreshold: Number(feeThreshold.value) > 0 ? Number(feeThreshold.value) : 10000000,
      highDiscount: Number(feeHighDiscount.value) > 0 ? Number(feeHighDiscount.value) : 0.7,
      lowDiscount: Number(feeLowDiscount.value) > 0 ? Number(feeLowDiscount.value) : 0.6,
      minFee: Number(feeMinFee.value) >= 0 ? Number(feeMinFee.value) : 0,
      types: {}
    };
    FEE_TYPES.forEach((t) => { cfg.types[t] = []; });
    feeRateTbl.querySelectorAll('tbody tr').forEach((tr) => {
      const limitInput = tr.querySelector('input[data-field="limit"]');
      const raw = String(limitInput.value || '').trim().toLowerCase();
      const limit = raw === 'inf' ? 'inf' : Math.max(0, Number(raw.replace(/,/g, '')) || 0);
      FEE_TYPES.forEach((t) => {
        const inp = tr.querySelector('input[data-type="' + t + '"]');
        cfg.types[t].push({ limit, rate: Math.max(0, Number(inp.value) || 0) });
      });
    });
    return cfg;
  }
  function csvCell(v) {
    const s = String(v == null ? '' : v);
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  function parseSimpleCsv(text) {
    const s = String(text || '');
    const rows = [];
    let row = [], cur = '', inQ = false;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (inQ) {
        if (ch === '"') {
          if (s[i + 1] === '"') { cur += '"'; i++; } else inQ = false;
        } else cur += ch;
      } else {
        if (ch === '"') inQ = true;
        else if (ch === ',') { row.push(cur); cur = ''; }
        else if (ch === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
        else if (ch !== '\r') cur += ch;
      }
    }
    if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
    return rows.filter((r) => r.some((c) => String(c).trim()));
  }
  function exportFeeCsv() {
    const rows = [['上限金额（元）', '工程费率(%)', '物资费率(%)', '服务费率(%)']];
    feeRateTbl.querySelectorAll('tbody tr').forEach((tr) => {
      const limit = tr.querySelector('input[data-field="limit"]').value.trim();
      rows.push([limit].concat(FEE_TYPES.map((t) => tr.querySelector('input[data-type="' + t + '"]').value)));
    });
    const csv = '\uFEFF' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n');
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url; a.download = '代理费率表模板.csv';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast('费率表已导出为 CSV');
  }
  function importFeeCsvText(text) {
    const rows = parseSimpleCsv(String(text || '').replace(/^\uFEFF/, ''));
    const dataRows = rows.slice(1).filter((r) => r.some((c) => String(c).trim()));
    if (!dataRows.length) throw new Error('CSV 没有数据行');
    const trs = [...feeRateTbl.querySelectorAll('tbody tr')];
    dataRows.forEach((r, i) => {
      const tr = trs[i];
      if (!tr) return;
      tr.querySelector('input[data-field="limit"]').value = String(r[0] || '').trim();
      FEE_TYPES.forEach((t, j) => {
        const inp = tr.querySelector('input[data-type="' + t + '"]');
        inp.value = String(Number(String(r[j + 1] || '').replace(/,/g, '')) || 0);
      });
    });
    toast('已导入 ' + Math.min(dataRows.length, trs.length) + ' 档费率，请点「保存计算设置」');
  }
  document.getElementById('feeExportBtn').addEventListener('click', exportFeeCsv);
  document.getElementById('feeImportBtn').addEventListener('click', () => document.getElementById('feeImportFile').click());
  document.getElementById('feeImportFile').addEventListener('change', (e) => {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    const reader = new FileReader();
    reader.onload = () => {
      try { importFeeCsvText(reader.result); }
      catch (err) { toast('导入失败：' + err.message); }
      e.target.value = '';
    };
    reader.readAsText(f, 'UTF-8');
  });
  feeEnabledToggle.addEventListener('click', () => feeEnabledToggle.classList.toggle('on'));
  feeTypeModeSeg.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    feeCfg.typeMode = b.dataset.mode === 'fixed' ? 'fixed' : 'auto';
    renderFeeCfg();
  });
  async function loadFeeCfg() {
    try {
      const c = await window.desktopAPI.getFeeConfig();
      if (c) {
        feeCfg = Object.assign({}, DEFAULT_FEE_CFG, c, {
          types: (c.types && Object.keys(c.types).length) ? c.types : JSON.parse(JSON.stringify(DEFAULT_FEE_CFG.types))
        });
      }
    } catch (e) {}
    renderFeeCfg();
  }
  document.getElementById('feeApplyBtn').addEventListener('click', async () => {
    try {
      const saved = await window.desktopAPI.setFeeConfig(collectFeeCfg());
      feeCfg = saved || collectFeeCfg();
      renderFeeCfg();
      toast('代理费计算设置已保存，正在重新计算…');
      notify();
      window.desktopAPI.reloadMain();
    } catch (e) { setStatus(feeStatus, '保存失败：' + e.message, 'err'); }
  });
  document.getElementById('feeResetBtn').addEventListener('click', async () => {
    feeCfg = JSON.parse(JSON.stringify(DEFAULT_FEE_CFG));
    try {
      const saved = await window.desktopAPI.setFeeConfig(feeCfg);
      feeCfg = saved || feeCfg;
    } catch (e) {}
    renderFeeCfg();
    toast('已恢复默认计算设置');
    notify();
    window.desktopAPI.reloadMain();
  });

  /* ---------- 网络代理 ---------- */
  const DEFAULT_PROXY_URL = 'http://10.22.138.21:8080';
  const proxyEnabledToggle = document.getElementById('proxyEnabledToggle');
  const proxyUrlInput = document.getElementById('proxyUrlInput');
  const proxyStatus = document.getElementById('proxyStatus');
  function describeProxy(cfg) {
    if (!cfg.enabled) return '当前代理：已关闭（网络请求直连）';
    return '当前代理：' + (cfg.url || '（未填写，直连）');
  }
  async function loadProxy() {
    let cfg = { enabled: true, url: DEFAULT_PROXY_URL };
    try { if (window.desktopAPI.getProxyConfig) cfg = await window.desktopAPI.getProxyConfig(); } catch (e) {}
    proxyEnabledToggle.classList.toggle('on', !!cfg.enabled);
    proxyUrlInput.value = cfg.url || '';
    setStatus(proxyStatus, describeProxy(cfg), cfg.enabled ? 'ok' : '');
  }
  proxyEnabledToggle.addEventListener('click', () => proxyEnabledToggle.classList.toggle('on'));
  document.getElementById('proxyApplyBtn').addEventListener('click', async () => {
    const cfg = { enabled: proxyEnabledToggle.classList.contains('on'), url: proxyUrlInput.value.trim() };
    try {
      const saved = await window.desktopAPI.setProxyConfig(cfg);
      setStatus(proxyStatus, describeProxy(saved), 'ok');
      toast('代理已保存，立即生效');
    } catch (e) { setStatus(proxyStatus, '保存失败：' + e.message, 'err'); }
  });
  document.getElementById('proxyResetBtn').addEventListener('click', async () => {
    proxyEnabledToggle.classList.add('on');
    proxyUrlInput.value = DEFAULT_PROXY_URL;
    try {
      const saved = await window.desktopAPI.setProxyConfig({ enabled: true, url: DEFAULT_PROXY_URL });
      setStatus(proxyStatus, describeProxy(saved), 'ok');
      toast('已恢复默认代理');
    } catch (e) { setStatus(proxyStatus, '恢复失败：' + e.message, 'err'); }
  });

  /* ---------- 初始化 ---------- */
  renderFilter();
  renderAxis();
  renderOpacity();
  renderWarn();
  renderOwners();
  renderSimpTabs(); renderSimpRules();
  fillSize();
  loadToggles();
  loadEvalOwners();
  loadSource();
  loadFeeCfg();
  loadProxy();
  loadUpdateCfg();
})();
