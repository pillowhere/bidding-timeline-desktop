/**
 * CSV → 时间轴数据转换器
 * 规则文档见根目录《CSV转时间轴数据说明.md》
 * 输出：{ P, events }，P 用「项目全称」作 key（通用，新增项目自动支持）
 *
 * 兼容两类数据源：
 *  - 旧台账（14 列，UTF-8，横杠日期）：所属项目 / 中标候选人公示时间(区间串) /
 *    确定成交供应商时间 / 中标通知书发送时间(含“未发送”文字)
 *  - 新全量数据（71/75 列，GBK，斜杠日期）：项目名称 / 公示状态+公示开始时间+公示结束时间 /
 *    成交状态+确定成交时间 / 中标通知书状态+中标通知书发送时间
 * 四类事件规则保持一致：已完成 > 待发送 > 公示到期 > 开标
 */
(function (global) {
  'use strict';

  // 解析单行 CSV（兼容简单场景；完整解析用 parseCSV）
  function parseCSVLine(line) {
    const out = [];
    let cur = '', inQ = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQ && line[i + 1] === '"') { cur += '"'; i++; }
        else inQ = !inQ;
      } else if (ch === ',' && !inQ) {
        out.push(cur); cur = '';
      } else {
        cur += ch;
      }
    }
    out.push(cur);
    return out;
  }

  // 完整 CSV 解析：支持引号包裹字段内的逗号、双引号转义、以及【跨行换行】
  // （部分台账的“授标原则”字段含换行，必须按状态机整体解析）
  function parseCSV(text) {
    const s = String(text).replace(/^\uFEFF/, '');
    const rows = [];
    let row = [], cur = '', inQ = false;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (inQ) {
        if (ch === '"') {
          if (s[i + 1] === '"') { cur += '"'; i++; }
          else inQ = false;
        } else {
          cur += ch; // 字段内换行原样保留
        }
      } else {
        if (ch === '"') inQ = true;
        else if (ch === ',') { row.push(cur); cur = ''; }
        else if (ch === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
        else if (ch === '\r') { /* 忽略 CR */ }
        else cur += ch;
      }
    }
    if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
    return rows.filter((r) => r.length > 1 || (r.length === 1 && r[0] !== ''));
  }

  // 提取日期 {y,m,d}，支持 "2026-12-16" / "2026/12/16 15:56" / 斜杠+任意时段
  function dayOf(s) {
    const m = String(s || '').match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
    return m ? { y: m[1], m: m[2].padStart(2, '0'), d: m[3].padStart(2, '0'), day: Number(m[3]) } : null;
  }
  // 日期 → 绝对日序号（以 2026-01-01 为第 0 天，UTC 避免时区/夏令时误差）。
  // 聚合键必须用完整年月日，否则 11/19 与 12/19 会因「日号相同」被错误合并。
  const IDX_BASE = Date.UTC(2026, 0, 1);
  const DAY_MS = 86400000;
  function dayIdx(o) {
    return Math.round((Date.UTC(Number(o.y), Number(o.m) - 1, Number(o.d)) - IDX_BASE) / DAY_MS);
  }
  function ymdFromIdx(idx) {
    const dt = new Date(IDX_BASE + idx * DAY_MS);
    return { y: String(dt.getUTCFullYear()), m: String(dt.getUTCMonth() + 1).padStart(2, '0'), d: String(dt.getUTCDate()).padStart(2, '0') };
  }
  // 提取到分钟 "2026-12-15 10:38" / "2026/12/17 8:56"
  function minuteOf(s) {
    const m = String(s || '').match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})\s+(\d{1,2}:\d{2})/);
    return m ? `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')} ${m[4]}` : null;
  }
  // 是否有具体时间（而非 — / 未发送 / 未确认 / 平台无记录 / 空）
  function hasTime(s) {
    return /\d{4}[-/]\d{1,2}[-/]\d{1,2}\s+\d{1,2}:\d{2}/.test(String(s || ''));
  }
  // 公示区间右端：取 "~" 后面的日期（旧台账格式）
  function pubRightDay(s) {
    const parts = String(s || '').split('~');
    if (parts.length < 2) return null;
    return dayOf(parts[1]);
  }

  /* ---------- 代理费计算（差额定率累进法） ----------
   * 默认费率与 D:\招标小助手3.0\服务费计算.html 一致；
   * 用户可在设置窗口改分段折扣阈值、高/低折扣、最低收费和 7 档费率。
   */
  const DEFAULT_FEE_TYPES = {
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
  };
  function normalizeFeeConfig(cfg) {
    const c = cfg && typeof cfg === 'object' ? cfg : {};
    const types = {};
    Object.keys(DEFAULT_FEE_TYPES).forEach((name) => {
      const rows = (c.types && c.types[name]) || DEFAULT_FEE_TYPES[name];
      types[name] = rows.map((r) => ({
        limit: r && String(r.limit).toLowerCase() === 'inf' ? 'inf' : Math.max(0, Number(r && r.limit) || 0),
        rate: Math.max(0, Number(r && r.rate) || 0)
      }));
    });
    return {
      enabled: c.enabled !== false,
      typeMode: c.typeMode === 'fixed' ? 'fixed' : 'auto',
      fixedType: ['工程费率', '物资费率', '服务费率'].includes(c.fixedType) ? c.fixedType : '物资费率',
      discountThreshold: Number(c.discountThreshold) > 0 ? Number(c.discountThreshold) : 10000000,
      highDiscount: Number(c.highDiscount) > 0 ? Number(c.highDiscount) : 0.7,
      lowDiscount: Number(c.lowDiscount) > 0 ? Number(c.lowDiscount) : 0.6,
      minFee: Number.isFinite(Number(c.minFee)) ? Number(c.minFee) : 0,
      types
    };
  }
  function feeTypeFromCategory(s, cfg) {
    if (cfg.typeMode === 'fixed') return cfg.fixedType;
    const v = String(s || '');
    if (/工程|施工|建设/.test(v)) return '工程费率';
    if (/物资|货物|设备|材料/.test(v)) return '物资费率';
    if (/服务|咨询|技术|检测/.test(v)) return '服务费率';
    return cfg.fixedType;
  }
  function parseAmount(s) {
    const m = String(s || '').replace(/,/g, '').match(/-?\d+(?:\.\d+)?/);
    return m ? Number(m[0]) : NaN;
  }
  function splitSlashList(s) {
    return String(s || '').split(/\s*\/\s*/).map((x) => x.trim()).filter(Boolean);
  }
  function calcTieredFee(amount, cfg, typeName) {
    const tiers = cfg.types[typeName] || cfg.types['物资费率'];
    let prev = 0, raw = 0;
    for (const t of tiers) {
      const upper = t.limit === 'inf' ? Infinity : Number(t.limit);
      if (!Number.isFinite(upper) && upper !== Infinity) continue;
      const part = Math.max(0, Math.min(amount, upper) - prev);
      if (part > 0) raw += part * (Number(t.rate) || 0) / 100;
      prev = upper;
      if (amount <= upper) break;
    }
    // 分段折扣：金额 ≥ 阈值用高折扣，低于阈值用低折扣。
    const discount = amount >= cfg.discountThreshold ? cfg.highDiscount : cfg.lowDiscount;
    let fee = raw * discount;
    if (amount > 0 && fee < cfg.minFee) fee = cfg.minFee;
    return Math.round(fee * 100) / 100;
  }
  // 中标金额/中标人可能都是 "A/B" 分段，按位置一一对应；数量不一致时平均分摊。
  function buildAwardInfo(amountRaw, winnerRaw, categoryRaw, cfg) {
    if (!cfg.enabled) return null;
    const amounts = splitSlashList(amountRaw).map(parseAmount).filter((n) => Number.isFinite(n) && n > 0);
    const names = splitSlashList(winnerRaw);
    if (!amounts.length) return null;
    const typeName = feeTypeFromCategory(categoryRaw, cfg);
    let awards;
    if (names.length && names.length === amounts.length) {
      awards = amounts.map((amt, i) => ({
        name: names[i], amount: amt, fee: calcTieredFee(amt, cfg, typeName), type: typeName
      }));
    } else if (names.length > 1 && amounts.length === 1) {
      const fee = calcTieredFee(amounts[0], cfg, typeName);
      awards = names.map((n) => ({
        name: n, amount: amounts[0] / names.length,
        fee: Math.round(fee / names.length * 100) / 100, type: typeName
      }));
    } else {
      awards = [{
        name: names[0] || '', amount: amounts[0],
        fee: calcTieredFee(amounts[0], cfg, typeName), type: typeName
      }];
    }
    return { type: typeName, awards };
  }

  // 找到真正的表头行：腾讯文档导出时第 1 行是 sheet 名（如「12.21-12.25」），
  // 第 2 行才是表头；多个 sheet 拼接时表头还会重复。取关键字段命中最多的前几行。
  function findHeaderRow(rows) {
    const keys = ['序号', '项目名称', '所属项目', '开标日期', '开标时间', '评标日期', '评标室', '公示状态', '公示结束时间', '中标候选人公示时间', '项目负责人', '项目负责人'];
    let best = 0, bestScore = -1;
    for (let i = 0; i < Math.min(6, rows.length); i++) {
      const line = (rows[i] || []).join(',');
      const score = keys.reduce((n, k) => n + (line.indexOf(k) >= 0 ? 1 : 0), 0);
      if (score > bestScore) { bestScore = score; best = i; }
    }
    return best;
  }
  // 把「含 sheet 名行 + 重复表头行」的原始行整理成 [表头, 数据行...]，
  // 供 csvToData 与评标解析共用。
  function normalizeRows(csvText) {
    const rows = parseCSV(csvText);
    if (rows.length < 2) return [];
    const hi = findHeaderRow(rows);
    const head = rows[hi];
    const out = [head];
    for (let i = hi + 1; i < rows.length; i++) {
      const r = rows[i];
      // 跳过重复表头行（与 head 相同）与全空行
      if (!r || r.every((c) => !String(c || '').trim())) continue;
      if (r.join(',') === head.join(',')) continue;
      out.push(r);
    }
    return out;
  }

  // today 接受完整日期对象 {y,m,d}（跟随系统时钟）；兼容旧调用的数字日号（按 2026-12 处理）。
  function csvToData(csvText, today, feeCfg) {
    const feeConfig = normalizeFeeConfig(feeCfg);
    let todayObj;
    if (today && typeof today === 'object' && today.y != null) {
      todayObj = { y: String(today.y), m: String(today.m).padStart(2, '0'), d: String(today.d).padStart(2, '0'), day: Number(today.d) };
    } else {
      const n = new Date();
      const dd = (today != null && !isNaN(today)) ? Number(today) : n.getDate();
      todayObj = { y: String(n.getFullYear()), m: String(n.getMonth() + 1).padStart(2, '0'), d: String(dd).padStart(2, '0'), day: dd };
    }
    const rows = normalizeRows(csvText);
    if (rows.length < 2) return { P: {}, events: [] };
    const head = rows[0];
    // 按优先级取字段：新全量数据字段名优先，回退旧台账字段名
    const C = (...names) => {
      for (const n of names) { const i = head.indexOf(n); if (i >= 0) return i; }
      return -1;
    };
    const iProj = C('所属项目', '项目名称');
    const iProjCode = C('项目编号');               // 聚合键：项目编号（显示仍用项目名称）
    const iName = C('标段名称');
    const iCode = C('标段编号');
    const iClar = C('澄清截止时间', '开标日期', '开标时间');   // 开标日：兼容台账「澄清截止时间」与计划表「开标日期/开标时间」
    const iPubRange = C('中标候选人公示时间');   // 旧：区间字符串
    const iPubEnd = C('公示结束时间');           // 新：区间右端
    const iPubState = C('公示状态');             // 新：1=已公示
    const iDeal = C('确定成交供应商时间', '确定成交时间');
    const iSend = C('中标通知书发送时间');
    const iSendState = C('中标通知书状态');      // 新：1=已发送
    const iStage = C('交易阶段', '当前步骤');    // 新全量数据：阶段字段
    const iOwner = C('采购负责人');               // 采购负责人（按项目聚合）
    const iTel = C('采购负责人联系方式');         // 采购负责人联系方式
    const iBuy = C('购买家数');                   // 购买家数（开标家数预警用）
    const iBid = C('投标家数');                   // 投标家数（开标家数预警用）
    const iSubmit = C('递交家数');                // 递交家数（标段数字点击切换用）
    const iBuyEnd = C('购买/下载结束时间');       // 购买/下载结束时间（48小时预警用，含时分）
    const iBidEnd = C('投标截止时间');            // 投标截止时间（48小时预警用，含时分）
    const iAmount = C('中标金额（元）', '中标金额(元)', '中标金额'); // 75列新增：中标金额
    const iWinner = C('中标人', '中标单位', '成交供应商');           // 75列新增：中标人
    const iCategory = C('项目类别', '采购类别');                     // 项目类别 → 自动选费率类型
    const dealLabel = head.indexOf('确定成交时间') >= 0 ? '确定成交时间' : '确定成交供应商时间';
    const isNewFormat = iPubEnd >= 0 && iPubState >= 0;
    // “文件编制”：阶段为「招标公告与文件」的标段，日期统一按今天（跟随系统时钟）
    const todayIdx = dayIdx(todayObj);

    const P = {};
    // buckets[kind][idx] = { projects:Set, times:{code:完整时间}, meta:[...], warn:... }
    // idx 为完整年月日对应的绝对日序号（跨月不冲突）；projects/times 键用项目编号，显示名称存 P[code].name。
    const buckets = {};

    function put(kind, dayObj, code, extra) {
      if (!dayObj) return;
      const bucketsK = buckets[kind] || (buckets[kind] = {});
      const key = dayIdx(dayObj);
      const b = bucketsK[key] || (bucketsK[key] = { projects: new Set(), times: {}, dayObj });
      b.projects.add(code);
      if (extra && extra.time) b.times[code] = extra.time;
      if (extra && extra.meta) b.meta = extra.meta;
      if (extra && extra.warn) b.warn = extra.warn;
    }

    rows.slice(1).forEach((r) => {
      if (iProj < 0 || !r[iProj]) return;
      const proj = r[iProj];                 // 项目名称：仅用于显示
      // 聚合键：优先用项目编号；无编号时回退到项目名称（兼容旧台账格式）
      const code = (iProjCode >= 0 ? String(r[iProjCode] || '').trim() : '') || proj;
      // 标段库：用项目编号作 key（同名项目不再误合并，改名项目也能正确聚合）
      if (!P[code]) {
        P[code] = {
          name: proj,                         // 显示用项目名称
          code: code,                         // 聚合用项目编号
          lots: [],
          owner: (iOwner >= 0 ? r[iOwner] : '') || '',  // 采购负责人（按项目聚合，取首行）
          tel: (iTel >= 0 ? r[iTel] : '') || ''          // 采购负责人联系方式
        };
      }
      const lot = {
        n: (iName >= 0 ? r[iName] : '') || '',
        c: (iCode >= 0 ? r[iCode] : '') || '',
        d: '',
        buy: (iBuy >= 0 ? r[iBuy] : '') || '',   // 购买家数
        bid: (iBid >= 0 ? r[iBid] : '') || '',   // 投标家数
        submit: (iSubmit >= 0 ? r[iSubmit] : '') || '', // 递交家数
        buyEnd: (iBuyEnd >= 0 ? r[iBuyEnd] : '') || '', // 购买/下载结束时间（含时分）
        bidEnd: (iBidEnd >= 0 ? r[iBidEnd] : '') || ''  // 投标截止时间（含时分）
      };
      P[code].lots.push(lot);

      const send = (iSend >= 0 ? r[iSend] : '') || '';
      const deal = (iDeal >= 0 ? r[iDeal] : '') || '';
      const clar = (iClar >= 0 ? r[iClar] : '') || '';
      const stage = (iStage >= 0 ? r[iStage] : '') || '';
      const sendHasTime = hasTime(send);
      const dealHasTime = hasTime(deal);

      // 优先级：文件编制(阶段=招标公告与文件) > 已完成 > 待发送 > 公示到期 > 开标
      let eventKind = null;
      if (stage === '招标公告与文件') {
        eventKind = '文件编制';
        put('文件编制', todayObj, code, { meta: ['当前阶段', '招标公告与文件'] });
      } else if (sendHasTime) {
        // 通知书已发送（新：状态=1 且发送时间有值；旧：发送时间为具体时间）
        eventKind = '已完成';
        put('已完成', dayOf(send), code, { time: minuteOf(send) || send });
      } else if (dealHasTime) {
        // 待发送：已确定成交但通知书尚无具体发送时间
        eventKind = '中标通知书待发送';
        put('中标通知书待发送', dayOf(deal), code, {
          meta: [dealLabel, minuteOf(deal) || deal],
          warn: '中标通知书：未发送（平台“待发送”）'
        });
      } else {
        // 公示到期：取公示区间右端（新=公示结束时间且状态=1；旧=区间串右端）
        let pubDay = null;
        if (isNewFormat) {
          const pubEnd = r[iPubEnd] || '';
          const stateOn = String(r[iPubState] || '') === '1';
          if (stateOn && (hasTime(pubEnd) || dayOf(pubEnd))) pubDay = dayOf(pubEnd);
        } else if (iPubRange >= 0) {
          pubDay = pubRightDay(r[iPubRange] || '');
        }
        if (pubDay) {
          put('候选人公示到期', pubDay, code, { meta: ['公示到期', `${pubDay.y}-${pubDay.m}-${pubDay.d}`] });
        } else {
          const clarDay = dayOf(clar);
          // 开标：只保留今天及之后（过去的开标不显示）——按绝对序号比较，跨月正确
          if (clarDay && dayIdx(clarDay) >= todayIdx) {
            put('开标', clarDay, code, {});
          }
        }
      }
      // 待发送/已完成卡片：按 73 中标金额 + 74 中标人 给出建议代理费
      if (eventKind === '中标通知书待发送' || eventKind === '已完成') {
        const award = buildAwardInfo(
          iAmount >= 0 ? r[iAmount] : '',
          iWinner >= 0 ? r[iWinner] : '',
          iCategory >= 0 ? r[iCategory] : '',
          feeConfig
        );
        if (award) lot.award = award;
      }
    });

    // buckets → events（按绝对日序号排序，输出真实年月日）
    const allIdx = new Set();
    Object.keys(buckets).forEach((kind) => Object.keys(buckets[kind]).forEach((i) => allIdx.add(Number(i))));
    const events = [];
    allIdx.forEach((idx) => {
      const cards = [];
      Object.keys(buckets).forEach((kind) => {
        const b = buckets[kind][idx];
        if (!b) return;
        const card = {
          kind,
          projects: [...b.projects],
          meta: b.meta || null,
          warn: b.warn || null
        };
        if (Object.keys(b.times).length) card.times = b.times;
        cards.push(card);
      });
      const ymd = ymdFromIdx(idx);
      const side = idx < todayIdx ? 'past' : (idx === todayIdx ? 'today' : 'future');
      events.push({ y: ymd.y, m: ymd.m, d: ymd.d, side, cards });
    });
    events.sort((a, b) => dayIdx(a) - dayIdx(b));

    // 确保今天锚点存在
    if (!events.some((e) => dayIdx(e) === todayIdx)) {
      const ymd = ymdFromIdx(todayIdx);
      events.push({ y: ymd.y, m: ymd.m, d: ymd.d, side: 'today', cards: [] });
      events.sort((a, b) => dayIdx(a) - dayIdx(b));
    }

    return { P, events };
  }

  // 评标源 → 评标记录数组（与 evaluation.json 的 records 同构）。
  // 支持两类结构：
  //  - 开评标计划表（腾讯文档）：序号/项目负责人/项目名称/评标日期/评标室/开标日期
  //  - 新全量数据（71列）：项目名称/评标状态/评标开始时间/评标结束时间/采购负责人/项目经理
  // 输出字段：seq/org/owner/project/openDate/planDate/evalDate/evalRoom/note/sheet
  function planToEvalRecords(csvText) {
    const rows = normalizeRows(csvText);
    if (rows.length < 2) return [];
    const head = rows[0];
    const C = (...names) => {
      for (const n of names) {
        const i = head.indexOf(n);
        if (i >= 0) return i;
      }
      return -1;
    };
    const cSeq = C('序号');
    const cOrg = C('局级单位');
    const cOwner = C('项目负责人', '采购负责人', '项目经理');
    const cProj = C('项目名称', '所属项目');
    const cOpen = C('开标日期', '开标时间');
    const cPlan = C('计划评标日期');
    const cHours = C('计划评标时长（小时）', '计划评标时长');
    const cEval = C('评标日期', '评标开始时间');
    const cRoom = C('评标室');
    const cNote = C('备注');
    const cEvalState = C('评标状态');
    if (cProj < 0 || cEval < 0) return [];
    const gv = (r, i) => (i >= 0 && i < r.length ? String(r[i] || '').trim() : '');
    const out = [];
    rows.slice(1).forEach((r) => {
      const proj = gv(r, cProj);
      let evalDate = gv(r, cEval);
      if (!proj || !evalDate) return;
      // 全量数据里评标状态可能标记"未评标"，且评标时间可能是占位符，过滤掉无日期的
      if (!dayOf(evalDate)) return;
      // 评标状态字段存在且明确为否定的，跳过（如"未评标""0"）
      const st = gv(r, cEvalState);
      if (st === '0' || st === '未评标' || st === '否') return;
      out.push({
        seq: gv(r, cSeq),
        org: gv(r, cOrg),
        owner: gv(r, cOwner),
        project: proj,
        openDate: gv(r, cOpen),
        planDate: gv(r, cPlan),
        planHours: gv(r, cHours),
        evalDate: evalDate,
        evalRoom: gv(r, cRoom),
        note: gv(r, cNote),
        sheet: ''
      });
    });
    return out;
  }

  global.CSVParser = {
    csvToData, parseCSV, parseCSVLine, dayOf, minuteOf, hasTime,
    normalizeRows, findHeaderRow, planToEvalRecords,
    normalizeFeeConfig, calcTieredFee, buildAwardInfo
  };
})(window);
