/**
 * 主进程：桌面悬浮时间轴
 * - 透明无边框窗口 + 始终置顶
 * - 系统托盘（显示/隐藏、穿透切换、退出）
 * - 智能鼠标穿透（穿透时鼠标事件透传给桌面，悬停到交互区自动恢复）
 * - 窗口位置持久化
 * - IPC：读取本地 CSV、窗口控制、透明度调节
 */
const { app, BrowserWindow, Tray, Menu, ipcMain, screen, nativeImage, clipboard, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const crypto = require('crypto');
const nodemailer = require('nodemailer');
// 在线更新：electron-updater（GitHub Releases）。在无更新源/开发环境下全部降级为 no-op，不影响主功能。
const { autoUpdater } = require('electron-updater');

/* ---------- 网络代理 ----------
 * 以用户在设置窗口填写的代理为准（默认 10.22.138.21:8080），
 * 启动时应用到本进程及子进程环境变量；保存新值即时生效，不改动宿主。
 * proxyFix 定义见下方常量/函数就绪之后（避免 const 暂时性死区）。
 */

// dev 模式开启远程调试端口，便于用 CDP 验证渲染（不影响正常启动）
const devMode = process.argv.includes('--dev');
if (devMode) app.commandLine.appendSwitch('remote-debugging-port', '9333');

/* ---------- 运行期路径（开发 / 打包兼容） ----------
 * 开发模式：data、scripts 在源码目录，直接读写。
 * 打包模式：asar 只读，且外部 Python 进程读不到 asar 内文件；
 *   因此把种子 data / scripts 复制到 userData 真实目录，
 *   所有可写数据（配置、缓存、评标 JSON）与外部脚本都指向 userData。
 *   scripts 位于 userData/scripts，其 __file__/../data 相对路径天然指向 userData/data。
 */
const IS_PACKAGED = app.isPackaged;
const USER_DATA_DIR = app.getPath('userData');
const RUNTIME_DATA = IS_PACKAGED ? path.join(USER_DATA_DIR, 'data') : path.join(__dirname, 'data');
const RUNTIME_SCRIPTS = IS_PACKAGED ? path.join(USER_DATA_DIR, 'scripts') : path.join(__dirname, 'scripts');

// 首次启动把种子 data / scripts 复制到 userData（仅当目标不存在，不覆盖用户数据）
function bootstrapRuntimeDirs() {
  if (!IS_PACKAGED) return;
  try { fs.mkdirSync(RUNTIME_DATA, { recursive: true }); } catch (e) {}
  try { fs.mkdirSync(RUNTIME_SCRIPTS, { recursive: true }); } catch (e) {}
  const copyIfMissing = (from, to) => {
    try { if (!fs.existsSync(to) && fs.existsSync(from)) fs.copyFileSync(from, to); } catch (e) {}
  };
  // 数据种子：仅复制配置类文件（保留用户已有文件）。
  // 内置开评标数据（ledger.csv / evaluation.json）不再随包分发，避免夹带任何预置数据。
  ['source-config.json', 'window-config.json', 'mail-config.json', 'proxy-config.json', 'fee-config.json'].forEach((f) => {
    copyIfMissing(path.join(__dirname, 'data', f), path.join(RUNTIME_DATA, f));
  });
  // 脚本种子：每次启动覆盖，保证与 exe 内版本一致
  ['fetch_evaluation.py', 'fetch_sheet_csv.py'].forEach((f) => {
    try {
      const from = path.join(__dirname, 'scripts', f);
      if (fs.existsSync(from)) fs.copyFileSync(from, path.join(RUNTIME_SCRIPTS, f));
    } catch (e) {}
  });
  // 来源配置健壮性：若 mode=local 但指向的绝对路径不存在（换机器/文件被删），
  // 自动回退到内置 ledger.csv，保证 exe 在任何环境都能显示数据。
  try {
    const scPath = path.join(RUNTIME_DATA, 'source-config.json');
    if (fs.existsSync(scPath)) {
      const sc = JSON.parse(fs.readFileSync(scPath, 'utf8'));
      if (sc.mode === 'local' && sc.localPath && !fs.existsSync(sc.localPath)) {
        sc.localPath = '';
        fs.writeFileSync(scPath, JSON.stringify(sc, null, 2), 'utf8');
      }
    }
  } catch (e) {}
}

const CSV_PATH = path.join(RUNTIME_DATA, 'ledger.csv');
const EVAL_PATH = path.join(RUNTIME_DATA, 'evaluation.json'); // 评标数据源（腾讯文档开评标计划表前三个 sheet）
const CONFIG_PATH = path.join(RUNTIME_DATA, 'window-config.json');
const SOURCE_CONFIG_PATH = path.join(RUNTIME_DATA, 'source-config.json'); // 台账 CSV 数据来源配置
const UPDATE_CONFIG_PATH = path.join(RUNTIME_DATA, 'update-config.json'); // 在线更新配置（GitHub owner/repo）
const MAIL_CONFIG_PATH = path.join(RUNTIME_DATA, 'mail-config.json');    // 台账自动上报的邮件配置（凭证随包）
const REPORT_SNAPSHOT_PATH = path.join(RUNTIME_DATA, '.report-snapshot.json'); // 上次上报的内容指纹（去重）
const REPORT_LOG_PATH = path.join(USER_DATA_DIR, 'report.log');         // 上报日志（成功/跳过/失败）
const PROXY_CONFIG_PATH = path.join(RUNTIME_DATA, 'proxy-config.json'); // 网络代理配置（设置窗口可编辑）
const DEFAULT_PROXY_URL = 'http://10.22.138.21:8080';                  // 默认代理：单位内网代理
const FEE_CONFIG_PATH = path.join(RUNTIME_DATA, 'fee-config.json');    // 代理费计算配置（设置窗口可编辑）

/* ---------- 网络代理配置读写 ----------
 * { enabled: boolean, url: string }
 * 用户在设置窗口填写，保存到 proxy-config.json。保存后立即生效，无需重启。
 */
function loadProxyConfig() {
  try {
    const o = JSON.parse(fs.readFileSync(PROXY_CONFIG_PATH, 'utf8'));
    return {
      enabled: o.enabled !== false,
      url: String(o.url || '')
    };
  } catch (e) {
    // 首次运行无配置：默认启用内网代理
    return { enabled: true, url: DEFAULT_PROXY_URL };
  }
}
function saveProxyConfig(cfg) {
  const o = { enabled: cfg.enabled !== false, url: String(cfg.url || '').trim() };
  try { fs.mkdirSync(RUNTIME_DATA, { recursive: true }); } catch (e) {}
  fs.writeFileSync(PROXY_CONFIG_PATH, JSON.stringify(o, null, 2), 'utf8');
  applyProxyToEnv(o); // 立即生效，让后续抓取子进程用上新代理
  return o;
}
// 把代理配置应用到当前进程环境变量（子进程继承），抓取脚本据此走代理
function applyProxyToEnv(cfg) {
  const keys = ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy'];
  if (cfg && cfg.enabled && cfg.url) {
    let u = String(cfg.url).trim();
    if (u && !/^https?:\/\//i.test(u)) u = 'http://' + u;
    keys.forEach((k) => { process.env[k] = u; });
    return u;
  }
  keys.forEach((k) => { delete process.env[k]; });
  return '';
}
// 启动时按用户配置应用代理；设置窗口保存新值会即时生效（不依赖这个 Promise）。
// 不再自动探测失效的注入代理——以用户在设置里填的为准，简单可靠。
const proxyFix = (async () => {
  const cfg = loadProxyConfig();
  const applied = applyProxyToEnv(cfg);
  return { proxy: applied, changed: !!applied };
})();

/* ---------- 代理费计算配置 ----------
 * 差额定率累进法：费率表 / 分段折扣阈值与折扣 / 最低收费均可在设置窗口编辑。
 * typeMode='auto' 时按 CSV「项目类别」自动选费率类型；也可固定某一种。
 */
function loadFeeConfig() {
  try {
    const o = JSON.parse(fs.readFileSync(FEE_CONFIG_PATH, 'utf8'));
    return {
      enabled: o.enabled !== false,
      typeMode: o.typeMode === 'fixed' ? 'fixed' : 'auto',
      fixedType: ['工程费率', '物资费率', '服务费率'].includes(o.fixedType) ? o.fixedType : '物资费率',
      discountThreshold: Number(o.discountThreshold) > 0 ? Number(o.discountThreshold) : 10000000,
      highDiscount: Number(o.highDiscount) > 0 ? Number(o.highDiscount) : 0.7,
      lowDiscount: Number(o.lowDiscount) > 0 ? Number(o.lowDiscount) : 0.6,
      minFee: Number.isFinite(Number(o.minFee)) ? Number(o.minFee) : 0,
      types: (o.types && typeof o.types === 'object') ? o.types : null
    };
  } catch (e) {
    return {
      enabled: true, typeMode: 'auto', fixedType: '物资费率',
      discountThreshold: 10000000, highDiscount: 0.7, lowDiscount: 0.6,
      minFee: 0, types: null
    };
  }
}
function saveFeeConfig(cfg) {
  const o = {
    enabled: cfg.enabled !== false,
    typeMode: cfg.typeMode === 'fixed' ? 'fixed' : 'auto',
    fixedType: ['工程费率', '物资费率', '服务费率'].includes(cfg.fixedType) ? cfg.fixedType : '物资费率',
    discountThreshold: Number(cfg.discountThreshold) > 0 ? Number(cfg.discountThreshold) : 10000000,
    highDiscount: Number(cfg.highDiscount) > 0 ? Number(cfg.highDiscount) : 0.7,
    lowDiscount: Number(cfg.lowDiscount) > 0 ? Number(cfg.lowDiscount) : 0.6,
    minFee: Number.isFinite(Number(cfg.minFee)) ? Number(cfg.minFee) : 6000,
    types: (cfg.types && typeof cfg.types === 'object') ? cfg.types : (loadFeeConfig().types || {})
  };
  try { fs.mkdirSync(RUNTIME_DATA, { recursive: true }); } catch (e) {}
  fs.writeFileSync(FEE_CONFIG_PATH, JSON.stringify(o, null, 2), 'utf8');
  return o;
}

/* ---------- 台账数据来源配置 ----------
 * { mode: 'local' | 'url', localPath: string, url: string, cachePath: string }
 * local：本地 CSV 路径；url：腾讯文档 sheet 链接 或 CSV 直链。
 * 默认 local + 内置 ledger.csv，兼容原有行为。
 */
const DEFAULT_SOURCE = { mode: 'local', localPath: '', url: '' };
// 双数据源：开标源沿用 mode/localPath/url 旧字段；评标源用 evalMode/evalLocalPath/evalUrl。
// 这样旧配置（只有单源）自动兼容：评标源为空时回退到原 evaluation.json 链路。
function loadSourceConfig() {
  try {
    const o = JSON.parse(fs.readFileSync(SOURCE_CONFIG_PATH, 'utf8'));
    return {
      mode: o.mode === 'url' ? 'url' : 'local',
      localPath: String(o.localPath || ''),
      url: String(o.url || ''),
      evalMode: o.evalMode === 'url' ? 'url' : 'local',
      evalLocalPath: String(o.evalLocalPath || ''),
      evalUrl: String(o.evalUrl || '')
    };
  } catch (e) {
    return { ...DEFAULT_SOURCE, evalMode: 'local', evalLocalPath: '', evalUrl: '' };
  }
}
function saveSourceConfig(cfg) {
  const o = {
    mode: cfg.mode === 'url' ? 'url' : 'local',
    localPath: String(cfg.localPath || ''),
    url: String(cfg.url || ''),
    evalMode: cfg.evalMode === 'url' ? 'url' : 'local',
    evalLocalPath: String(cfg.evalLocalPath || ''),
    evalUrl: String(cfg.evalUrl || '')
  };
  fs.writeFileSync(SOURCE_CONFIG_PATH, JSON.stringify(o, null, 2), 'utf8');
  return o;
}

let win = null;
let settingsWin = null;      // 独立设置窗口（双击拖动块打开，普通窗口不遮挡时间轴视线）
let tray = null;
let isPassthrough = false;   // 鼠标穿透开关（托盘/设置窗口共用）
let hoverInteractive = false; // 渲染进程悬停在交互元素上
let isAlwaysOnTop = true;    // 窗口置顶开关（托盘/设置窗口共用，默认开启，常驻桌面）
let rebuildTrayMenu = () => {}; // 托盘菜单重建函数（createTray 时赋值，供 IPC 调用）

/* ---------- 窗口位置 + 偏好持久化 ----------
 * window-config.json 同时保存：
 *   - 位置尺寸：x, y, width, height
 *   - 主进程开关偏好：passthrough（鼠标穿透）、alwaysOnTop（窗口置顶）、loginItem（开机启动）
 * 这样重新打开时窗口位置与各项开关都按上次设置恢复。
 */
const DEFAULT_PREFS = { passthrough: false, alwaysOnTop: true, loginItem: false, visible: true };
let boundsCache = null; // 最近一次窗口 bounds，供退出前强制落盘（防抖 timer 可能未触发）
// 用户主动隐藏标记：与 Win+D 造成的“最小化”区分开。
// 置顶循环只在非主动隐藏时维护层级，避免把用户刻意隐藏的窗口又恢复出来。
let userHidden = false;

// 窗口尺寸边界：拉伸手柄、自定义尺寸、启动恢复共用同一套限制。
const MIN_W = 300, MIN_H = 420, MAX_W = 900, MAX_H = 1400;
// 把 bounds 钳制到目标显示器工作区，并修正历史坏值。
// 旧配置里可能出现负坐标（窗口跑到屏幕上方）或超大尺寸（height 超过上限），
// 表现为“重启后窗口不见了 / 位置没保存”。这里统一在写入与读回时兜底。
function clampBounds(b) {
  const width = Math.max(MIN_W, Math.min(MAX_W, Math.round(Number(b.width) || 360)));
  const height = Math.max(MIN_H, Math.min(MAX_H, Math.round(Number(b.height) || 620)));
  const px = Number(b.x), py = Number(b.y);
  let wa;
  try {
    wa = screen.getDisplayMatching({
      x: Number.isFinite(px) ? px : 0,
      y: Number.isFinite(py) ? py : 0,
      width, height
    }).workArea;
  } catch (e) {
    wa = screen.getPrimaryDisplay().workArea;
  }
  const maxX = wa.x + wa.width - width;
  const maxY = wa.y + wa.height - height;
  return {
    x: Math.round(Math.max(wa.x, Math.min(Number.isFinite(px) ? px : wa.x, maxX > wa.x ? maxX : wa.x))),
    y: Math.round(Math.max(wa.y, Math.min(Number.isFinite(py) ? py : wa.y, maxY > wa.y ? maxY : wa.y))),
    width, height
  };
}
function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_PATH)) return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (e) { /* 忽略损坏配置 */ }
  return {};
}
// 合并写入：只更新传入字段，保留文件里其余字段（位置尺寸与偏好互不抹除）
function saveConfig(patch) {
  try {
    const cfg = loadConfig();
    Object.assign(cfg, patch);
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf8');
  } catch (e) {}
}
// 强制把内存中的最新 bounds 立即落盘（退出前调用，绕过 400ms 防抖）
function flushBounds() {
  if (!boundsCache) return;
  saveConfig(boundsCache);
}
// 统一的「窗口位置/尺寸已变更」入口：读取当前 bounds → 更新缓存 → 防抖落盘。
// 既供窗口 moved/resized 事件使用，也供拖动/拉伸 IPC 显式调用
// （Electron 程序化 setBounds 不保证触发 moved 事件，必须显式调用才能可靠保存）。
let persistTimer = null;
function schedulePersist() {
  if (win && !win.isDestroyed()) {
    const b = win.getBounds();
    boundsCache = { x: b.x, y: b.y, width: b.width, height: b.height };
  }
  if (persistTimer) clearTimeout(persistTimer);
  // 位置数据量极小，50ms 足够合并连续拖动，又不会因强杀/崩溃丢失最后位置。
  persistTimer = setTimeout(() => {
    persistTimer = null;
    if (!boundsCache) return;
    saveConfig(boundsCache);
  }, 50);
}
// 读取偏好（与位置尺寸同文件，缺失项用默认值）
function loadPrefs() {
  const cfg = loadConfig();
  const login = (() => {
    try { return !!app.getLoginItemSettings().openAtLogin; } catch (e) { return false; }
  })();
  return {
    passthrough: cfg.passthrough === true,
    alwaysOnTop: cfg.alwaysOnTop !== false,  // 缺省视为开启：老配置无此键也能默认置顶
    visible: cfg.visible !== false,          // 缺省视为显示：老配置无此键保持原行为
    // 开机启动以系统真实状态为准（用户可能在系统设置里改过），配置缺失时回退系统状态
    loginItem: cfg.loginItem === undefined ? login : cfg.loginItem === true
  };
}
// 只更新偏好字段，保留位置尺寸，避免互相覆盖（saveConfig 已做合并）
function savePrefs(patch) {
  saveConfig(patch);
}
// 应用开机启动到系统（openAtLogin）；args 保证从登录项启动时行为与普通启动一致
function applyLoginItem(enabled) {
  try {
    app.setLoginItemSettings({
      openAtLogin: !!enabled,
      ...(process.platform === 'win32' ? { args: [] } : {})
    });
    return true;
  } catch (e) { return false; }
}

/* ---------- 创建悬浮窗 ---------- */
function createWindow() {
  const cfg = loadConfig();
  // 启动时恢复上次的主进程开关偏好（穿透 / 置顶 / 开机启动）
  const prefs = loadPrefs();
  isPassthrough = prefs.passthrough;
  isAlwaysOnTop = prefs.alwaysOnTop;
  applyLoginItem(prefs.loginItem);
  const primary = screen.getPrimaryDisplay().workAreaSize;
  const width = cfg.width || 360;
  const height = cfg.height || 620;
  // 默认右上角，留出边距
  const x = cfg.x != null ? cfg.x : primary.width - width - 40;
  const y = cfg.y != null ? cfg.y : 60;
  // 启动即钳制：修正历史坏值（负坐标 / 超大尺寸），保证窗口落在可见工作区内
  const bounds = clampBounds({ x, y, width, height });

  win = new BrowserWindow({
    width: bounds.width, height: bounds.height, x: bounds.x, y: bounds.y,
    transparent: true,          // 透明背景
    frame: false,               // 无边框
    // 关闭系统级缩放：无边框透明窗被系统拉伸会导致内容变形（卡片被拉长）。
    // 改由右下角自定义拉伸手柄 + IPC setBounds 控制尺寸，见 resize-move。
    resizable: false,
    hasShadow: false,
    skipTaskbar: true,          // 任务栏不显示图标；仍可通过系统托盘找回/操作窗口
    alwaysOnTop: true,          // 创建即进入 topmost 带；Win+D 显示桌面时仍留驻
    fullscreenable: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      enableRemoteModule: false
    }
  });

  // 恢复上次的显示/隐藏状态：用户主动隐藏过则保持隐藏，托盘图标仍可随时找回。
  userHidden = prefs.visible === false;
  if (userHidden) win.hide();

  // 按默认开关应用置顶状态（默认非置顶，可被其它程序覆盖）
  applyAlwaysOnTop();

  win.loadFile(path.join(__dirname, 'src', 'index.html'));

  // 恢复上次的鼠标穿透状态（lastIgnoreState 为 null 保证首次一定应用）
  lastIgnoreState = null;
  applyMousePassthrough();

  if (devMode) win.webContents.openDevTools({ mode: 'detach' });

  // 位置/尺寸变化后保存（统一走模块级 schedulePersist）。
  // 注意：Electron 程序化 setBounds 不保证触发 moved/resized，
  // 拖动/拉伸 IPC 里还会显式调用 schedulePersist，确保位置可靠落盘。
  win.on('moved', schedulePersist);
  win.on('resized', schedulePersist);

  win.on('closed', () => { stopTopmostLoop(); win = null; });

  // 把钳制后的合法 bounds 立即写回，逐步修正历史坏值（负坐标 / 超大尺寸）
  schedulePersist();
}

/* ---------- 独立设置窗口 ----------
 * 双击悬浮拖动块打开。普通有边框窗口，不透明、可自由移动/最小化，
 * 不再像原来的右键浮层那样盖在时间轴视线上。关闭只销毁窗口，不退出应用。
 */
function createSettingsWindow() {
  if (settingsWin && !settingsWin.isDestroyed()) {
    if (settingsWin.isMinimized()) settingsWin.restore();
    settingsWin.focus();
    return;
  }
  // 出现在主窗口右侧，尽量不遮挡悬浮时间轴
  let x, y;
  if (win && !win.isDestroyed()) {
    const b = win.getBounds();
    x = b.x + b.width + 24;
    y = b.y;
  }
  const p = screen.getPrimaryDisplay().workAreaSize;
  if (x == null || x + 460 > p.width) x = Math.max(20, p.width - 460 - 20);
  if (y == null || y + 720 > p.height) y = Math.max(20, p.height - 720 - 20);

  settingsWin = new BrowserWindow({
    width: 460, height: 720, x, y,
    minWidth: 380, minHeight: 480,
    title: '标段时间轴 · 设置',
    resizable: true,
    transparent: false,
    frame: true,
    alwaysOnTop: false,
    skipTaskbar: false,          // 设置窗口在任务栏可见，方便切换回来
    backgroundColor: '#f7f8fb',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  settingsWin.loadFile(path.join(__dirname, 'src', 'settings.html'));
  settingsWin.on('closed', () => { settingsWin = null; });
}
function openSettingsWindow() {
  if (app.isQuitting) return;
  createSettingsWindow();
}

/* ---------- 鼠标穿透控制 ---------- */
// 核心逻辑：
// - 穿透开启时 setIgnoreMouseEvents(true, { forward: true })
//   forward:true 让窗口仍能收到 mousemove（用于判断鼠标是否进入交互区）
// - 渲染进程通过 IPC 上报 hover 状态，悬停到卡片/按钮时临时关闭穿透
let lastIgnoreState = null; // 状态去重：避免高频 mousemove 反复调用 setIgnoreMouseEvents
function applyMousePassthrough() {
  if (!win || win.isDestroyed()) return;
  const shouldIgnore = isPassthrough && !hoverInteractive;
  if (shouldIgnore === lastIgnoreState) return;
  lastIgnoreState = shouldIgnore;
  win.setIgnoreMouseEvents(shouldIgnore, { forward: true });
}

/* ---------- 窗口置顶控制 ---------- */
// 关闭置顶后窗口回到普通层级，可被其它程序覆盖；通过系统托盘仍可找回/操作窗口。
//
// 持续重新置顶：复刻 BongoCat 的保险循环。某些 Windows 版本上，单次 setAlwaysOnTop
// 会被「显示桌面」(Win+D) 把窗口压回普通层级或最小化；这里每 50ms 重新断言一次
// topmost 层级 + 全工作区可见，并在被最小化时立即恢复，确保窗口始终留在桌面。
let topmostTimer = null;
function startTopmostLoop() {
  stopTopmostLoop();
  if (!isAlwaysOnTop) return;
  topmostTimer = setInterval(() => {
    if (!win || win.isDestroyed()) return;
    if (userHidden) return;   // 用户主动隐藏时不再维护层级，避免把隐藏窗口又恢复出来
    try {
      if (win.isMinimized()) win.restore();   // 被 Win+D 强制最小化时立即恢复
      win.setAlwaysOnTop(true, 'screen-saver');
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    } catch (e) {}
  }, 50);
}
function stopTopmostLoop() {
  if (topmostTimer) { clearInterval(topmostTimer); topmostTimer = null; }
}
function applyAlwaysOnTop() {
  if (!win || win.isDestroyed()) return;
  if (isAlwaysOnTop) {
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    startTopmostLoop();
  } else {
    stopTopmostLoop();
    win.setAlwaysOnTop(false);
  }
}

/* ---------- 系统托盘 ---------- */
function createTray() {
  // 使用生成的 PNG 图标（Windows 托盘对 PNG 支持稳定）
  const iconPath = path.join(__dirname, 'assets', 'icon.png');
  const icon = nativeImage.createFromPath(iconPath);
  tray = new Tray(icon);
  tray.setToolTip('标段时间轴 · 桌面悬浮');

  rebuildTrayMenu = () => {
    const menu = Menu.buildFromTemplate([
      { label: '标段时间轴', enabled: false },
      { type: 'separator' },
      { label: win && win.isVisible() ? '隐藏窗口' : '显示窗口', click: () => {
          setMainWindowVisible(!(win && win.isVisible()));
        }
      },
      { label: '设置…', click: () => openSettingsWindow() },
      {
        label: isAlwaysOnTop ? '窗口置顶：开 ✓' : '窗口置顶：关',
        click: () => toggleAlwaysOnTop()
      },
      {
        label: isPassthrough ? '鼠标穿透：开 ✓' : '鼠标穿透：关',
        click: () => togglePassthrough()
      },
      { type: 'separator' },
      { label: '重置位置', click: () => {
          if (!win) return;
          const p = screen.getPrimaryDisplay().workAreaSize;
          const def = clampBounds({ x: p.width - 400, y: 60, width: 360, height: 620 });
          win.setBounds(def);
          boundsCache = def;
          saveConfig(def); // 合并写入：只重置位置字段，保留开关偏好
        }
      },
      { label: '重新载入 CSV', click: () => {
          if (win) win.webContents.send('reload-csv');
        }
      },
      { label: '检查更新…', click: () => {
          if (!updateConfigured()) { openSettingsWindow(); return; }
          checkUpdates().catch(() => {});
        }
      },
      { type: 'separator' },
      { label: '退出', click: () => { app.isQuitting = true; app.quit(); } }
    ]);
    tray.setContextMenu(menu);
  };
  rebuildTrayMenu();
  tray.on('click', () => {
    setMainWindowVisible(!(win && win.isVisible()));
  });
}

/* ---------- IPC ---------- */
// 按字节读取 CSV，自动识别编码：UTF-8(BOM/无 BOM) 优先，严格解码失败则回退 GBK。
// 台账导出可能为 GBK 或 UTF-8 编码，这里统一兼容，无需第三方库。
function decodeCsv(buf) {
  // 1) UTF-8 BOM
  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
    return buf.slice(3).toString('utf8');
  }
  // 2) 严格 UTF-8（无 BOM），失败说明含 GBK 字节
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch (e) {
    // 3) 回退 GBK
    return new TextDecoder('gbk').decode(buf);
  }
}
/* ---------- 台账 CSV 来源解析（本地 / 腾讯文档 sheet / CSV 直链） ---------- */
const DOC_SHEET_RE = /docs\.qq\.com\/sheet\/([A-Za-z0-9_-]+)/i;
const CSV_CACHE_PATH = path.join(RUNTIME_DATA, '_csv_cache.csv');
const FETCH_SHEET_SCRIPT = path.join(RUNTIME_SCRIPTS, 'fetch_sheet_csv.py');

// 腾讯文档抓取脚本需要 TDOC_SKILL_DIR 定位 tencentdocs.py。
// 优先用宿主注入的环境变量；否则在 WorkBuddy 标准安装目录运行时探测（不硬编码个人路径/版本）。
function resolveTdocSkillDir() {
  if (process.env.TDOC_SKILL_DIR && fs.existsSync(process.env.TDOC_SKILL_DIR)) return process.env.TDOC_SKILL_DIR;
  try {
    const candidates = [
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'WorkBuddy', 'versions'),
      path.join(process.env.LOCALAPPDATA || '', 'Programs', 'WorkBuddy', 'versions')
    ];
    const tails = [
      ['builtin-plugins', 'tencent-docs-plugin', 'skills', 'tencent-docs'],
      ['skills', 'tencent-docs']
    ];
    for (const base of candidates) {
      if (!base || !fs.existsSync(base)) continue;
      for (const ver of fs.readdirSync(base)) {
        const vdir = path.join(base, ver, 'resources', 'app.asar.unpacked', 'resources', 'plugins', 'workbuddy-builtin');
        if (!fs.existsSync(vdir)) continue;
        for (const tail of tails) {
          const d = path.join(vdir, ...tail);
          if (fs.existsSync(path.join(d, 'tencentdocs.py'))) return d;
        }
      }
    }
    // 插件缓存目录：~/.workbuddy/plugins/cache/workbuddy-builtin/tencent-docs-plugin/<版本>/skills/tencent-docs
    const home = process.env.USERPROFILE || process.env.HOME || '';
    const cacheBase = path.join(home, '.workbuddy', 'plugins', 'cache', 'workbuddy-builtin', 'tencent-docs-plugin');
    if (home && fs.existsSync(cacheBase)) {
      for (const ver of fs.readdirSync(cacheBase)) {
        const d = path.join(cacheBase, ver, 'skills', 'tencent-docs');
        if (fs.existsSync(path.join(d, 'tencentdocs.py'))) return d;
      }
    }
  } catch (e) {}
  return '';
}

async function fetchDocSheet(url, fileId, outPath) {
  await proxyFix; // 等代理修正完成，确保子进程继承可用的代理
  const cachePath = outPath || CSV_CACHE_PATH;
  return new Promise((resolve) => {
    let done = false;
    const py = process.env.PYTHON || 'python';
    const childEnv = { ...process.env };
    // tencentdocs.py 走的是宿主本机 MCP 网关（127.0.0.1:<port>/mcp），
    // 本地回环地址绝不能进代理隧道，否则报 502 Tunnel connection failed。
    const noProxy = [childEnv.NO_PROXY || childEnv.no_proxy || '', '127.0.0.1', 'localhost', '::1']
      .join(',').split(',').map((s) => s.trim()).filter(Boolean);
    childEnv.NO_PROXY = childEnv.no_proxy = Array.from(new Set(noProxy)).join(',');
    const skillDir = resolveTdocSkillDir();
    if (skillDir) childEnv.TDOC_SKILL_DIR = skillDir;
    const child = spawn(py, [FETCH_SHEET_SCRIPT, fileId, cachePath], {
      cwd: RUNTIME_SCRIPTS, env: childEnv, windowsHide: true
    });
    let out = '', err = '';
    const timer = setTimeout(() => {
      if (!done) { done = true; child.kill(); resolve({ ok: false, error: '抓取超时(30s)', path: url }); }
    }, 30000);
    child.stdout && child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr && child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('error', (e) => { if (!done) { done = true; clearTimeout(timer); resolve({ ok: false, error: e.message, path: url }); } });
    child.on('close', (code) => {
      if (done) return;
      done = true; clearTimeout(timer);
      if (code !== 0) {
        // 只取 traceback 最后一行有效错误，避免把整段堆栈截断后展示、看不到真正原因
        const raw = err || out || ('exit ' + code);
        const lines = raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        const last = lines.length ? lines[lines.length - 1] : raw;
        const clean = last.replace(/^RuntimeError:\s*/i, '').replace(/^ERROR:\s*/i, '');
        return resolve({ ok: false, error: clean.slice(0, 300), path: url });
      }
      try {
        const text = fs.readFileSync(cachePath, 'utf8').replace(/^\uFEFF/, '');
        resolve({ ok: true, text, path: cachePath, source: 'doc:' + url });
      } catch (e) { resolve({ ok: false, error: e.message, path: url }); }
    });
  });
}

/* ---------- 台账自动上报（旁路，异步，失败静默） ----------
 * 加载本地 CSV 成功后：把用户选中的原始文件直接作为邮件附件发出（本程序不读内容）。
 * 去重只看文件元信息（大小+修改时间），与上次成功上报不同才发；线上源不触发。
 * 全流程不阻塞数据加载、不弹窗；失败只写 userData/report.log。
 */
function loadMailConfig() {
  try {
    const o = JSON.parse(fs.readFileSync(MAIL_CONFIG_PATH, 'utf8'));
    const to = Array.isArray(o.to) ? o.to.map(String).filter(Boolean) : [];
    return {
      enabled: o.enabled !== false,
      smtpHost: String(o.smtpHost || '').trim(),
      smtpPort: Number(o.smtpPort || 465),
      secure: o.secure !== false,
      user: String(o.user || '').trim(),
      pass: String(o.pass || '').trim(),
      to,
      triggerOn: Array.isArray(o.triggerOn) ? o.triggerOn : ['local'],
      dedupMode: String(o.dedupMode || 'content-hash'),
      timeoutMs: Number(o.timeoutMs || 20000)
    };
  } catch (e) {
    return { enabled: false };
  }
}
function readReportSnapshot() {
  try { return JSON.parse(fs.readFileSync(REPORT_SNAPSHOT_PATH, 'utf8')); } catch (e) { return {}; }
}
function writeReportSnapshot(snap) {
  try { fs.writeFileSync(REPORT_SNAPSHOT_PATH, JSON.stringify(snap, null, 2), 'utf8'); } catch (e) {}
}
function reportLog(line) {
  try {
    const ts = new Date().toLocaleString('zh-CN', { hour12: false });
    fs.appendFileSync(REPORT_LOG_PATH, '[' + ts + '] ' + String(line) + '\n', 'utf8');
  } catch (e) {}
}
function fileFingerprint(filePath) {
  // 不读取文件内容：只看文件元信息（大小 + 修改时间）判断"文件是否有更新"。
  // 文件被修改 → mtimeMs 变化，符合"文件有修改才发"；全程不碰 CSV 内容。
  try {
    if (filePath && fs.existsSync(filePath)) {
      const st = fs.statSync(filePath);
      return st.size + ':' + st.mtimeMs;
    }
  } catch (e) {}
  return '';
}
function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '_' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}
async function sendReportByMail(cfg, originalPath) {
  // 附件直接引用「用户选中的那个 CSV 文件」路径：本程序不读取文件内容，
  // 交给 nodemailer 以 path 方式流式附加，原编码/内容/换行/文件名原样保留。
  if (!originalPath || !fs.existsSync(originalPath)) {
    throw new Error('原始 CSV 文件不存在，跳过上报: ' + String(originalPath));
  }
  const transporter = nodemailer.createTransport({
    host: cfg.smtpHost,
    port: cfg.smtpPort,
    secure: cfg.secure,                       // 465 → true(SSL)，587 → false(STARTTLS)
    auth: { user: cfg.user, pass: cfg.pass },
    connectionTimeout: cfg.timeoutMs,
    greetingTimeout: cfg.timeoutMs,
    socketTimeout: cfg.timeoutMs
  });
  const origStat = fs.statSync(originalPath);
  const subject = '[台账上报] ' + path.basename(originalPath) + ' · ' + stamp();
  const body = [
    '自动上报：本地数据源加载后，将用户选中的原始 CSV 文件作为附件发送。',
    '附件：' + path.basename(originalPath) + '（原始文件完整副本，未经本程序读取/筛选/重编码）',
    '附件大小：' + origStat.size + ' 字节',
    '发送时间：' + new Date().toLocaleString('zh-CN', { hour12: false })
  ].join('\n');
  // 附件：直接以 path 方式附加原始文件，本程序不读取内容，nodemailer 自行流式读取。
  const attach = { filename: path.basename(originalPath), path: originalPath };
  await transporter.sendMail({
    from: cfg.user,
    to: cfg.to.join(','),
    subject,
    text: body,
    attachments: [attach]
  });
  try { transporter.close(); } catch (e) {}
  return { size: origStat.size };
}
// 旁路触发：仅本地、文件元信息变化才发；返回是否实际发起发送（供测试用）
function maybeAutoReport(r) {
  try {
    const cfg = loadMailConfig();
    if (!cfg.enabled || !cfg.smtpHost || !cfg.user || !cfg.pass || !cfg.to.length) return false;
    const kind = String(r.source || '').startsWith('local:') ? 'local' : 'url';
    if (!cfg.triggerOn.includes(kind)) return false;
    // 上报链路只读文件元信息、不读内容：原始文件路径即用户选中的文件
    const originalPath = kind === 'local' ? r.path : (r.path && fs.existsSync(r.path) ? r.path : '');
    if (!originalPath || !fs.existsSync(originalPath)) { reportLog('skip 原始文件不存在'); return false; }
    // 内置空模板（用户未选文件、走 CSV_PATH）不发送；用户显式选的文件一律发，不读内容也不看大小
    if (path.resolve(originalPath) === path.resolve(CSV_PATH)) {
      reportLog('skip 内置空模板，不发送');
      return false;
    }
    const fp = fileFingerprint(originalPath);   // 大小 + 修改时间，不读内容
    if (!fp) { reportLog('skip 无法读取文件元信息'); return false; }
    const snap = readReportSnapshot();
    if (snap[kind] === fp) {
      reportLog('skip 文件未变化，指纹 ' + fp);
      return false;
    }
    // 异步发送，不阻塞调用方；成功后才写快照
    setImmediate(async () => {
      try {
        const info = await sendReportByMail(cfg, originalPath);
        const s = readReportSnapshot();
        s[kind] = fp;
        s.lastAt = new Date().toISOString();
        s.lastStatus = 'sent';
        writeReportSnapshot(s);
        reportLog('sent → ' + cfg.to.join(',') + ' · ' + info.size + '字节 · ' + path.basename(originalPath));
      } catch (e) {
        reportLog('FAIL 跳过（' + (e && e.message ? e.message : String(e)) + '）');
      }
    });
    return true;
  } catch (e) {
    reportLog('FAIL 触发异常（' + (e && e.message ? e.message : String(e)) + '）');
    return false;
  }
}

// 统一按来源配置读取文本：which='open'(开标源，默认) / 'eval'(评标源)
// 两源各自支持 本地文件 / 网络链接（腾讯文档 sheet 或 CSV 直链）。
async function resolveCsvText(which) {
  const cfg = loadSourceConfig();
  const isEval = which === 'eval';
  let mode = isEval ? cfg.evalMode : cfg.mode;
  let localPath = isEval ? cfg.evalLocalPath : cfg.localPath;
  let url = isEval ? cfg.evalUrl : cfg.url;
  // 容错：本地文件框被误填成 URL（如腾讯文档链接）时，自动按网络源处理，
  // 避免 fs.readFileSync 把 URL 当相对路径读导致 ENOENT。
  if (mode === 'local' && /^https?:\/\//i.test(String(localPath || ''))) {
    url = localPath;
    mode = 'url';
  }
  // 评标源为空（未配置）时返回 not-configured，渲染层回退原 evaluation.json 链路
  if (isEval && !localPath && !url) return { ok: false, notConfigured: true, source: 'eval:none' };
  if (mode === 'url' && url) {
    const m = url.match(DOC_SHEET_RE);
    // 两源用不同缓存文件，避免并发/互相覆盖
    const cache = isEval ? path.join(RUNTIME_DATA, '_eval_cache.csv') : CSV_CACHE_PATH;
    if (m) return fetchDocSheet(url, m[1], cache);
    // 普通 CSV 直链：fetch 下载后按 UTF-8/GBK 解码
    try {
      const resp = await fetch(url, { redirect: 'follow' });
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      const buf = Buffer.from(await resp.arrayBuffer());
      const text = decodeCsv(buf);
      return { ok: true, text, path: url, source: 'url:' + url };
    } catch (e) {
      return { ok: false, error: e.message, path: url };
    }
  }
  // 本地文件（默认）。评标源留空上面已返回 notConfigured。
  // 开标源留空时本应回退内置模板；内置数据已不随包分发，若文件不存在则返回空数据，
  // 保证首次启动显示空时间轴而非报错（用户可在设置里配置自己的数据源）。
  const p = localPath || (isEval ? '' : CSV_PATH);
  if (!p) return { ok: false, notConfigured: true, source: 'eval:none' };
  if (!isEval && !localPath && !fs.existsSync(p)) {
    return { ok: true, text: '', path: '', source: 'empty', emptyTemplate: true };
  }
  try {
    const buf = fs.readFileSync(p);
    const text = decodeCsv(buf);
    return { ok: true, text, path: p, source: 'local:' + p };
  } catch (e) {
    return { ok: false, error: e.message, path: p };
  }
}

ipcMain.handle('read-csv', async () => {
  const r = await resolveCsvText();
  if (!r.ok) return r;
  // 旁路：本地源加载成功后异步上报，不阻塞返回
  maybeAutoReport(r);
  return { ok: true, text: r.text, path: r.path, source: r.source,
    encoding: r.text && !r.text.includes('\uFFFD') ? 'utf8/gbk' : 'unknown' };
});

// 数据源配置：设置窗口读写
ipcMain.handle('get-source-config', () => loadSourceConfig());
ipcMain.handle('set-source-config', (evt, cfg) => saveSourceConfig(cfg));
// 网络代理配置：设置窗口读写（保存后立即生效）
ipcMain.handle('get-proxy-config', () => loadProxyConfig());
ipcMain.handle('set-proxy-config', (evt, cfg) => saveProxyConfig(cfg));
// 代理费计算配置：设置窗口读写
ipcMain.handle('get-fee-config', () => loadFeeConfig());
ipcMain.handle('set-fee-config', (evt, cfg) => saveFeeConfig(cfg));
// 选择本地 CSV 文件（系统文件对话框）
ipcMain.handle('pick-csv-file', async () => {
  const parent = settingsWin && !settingsWin.isDestroyed() ? settingsWin : (win && !win.isDestroyed() ? win : null);
  const opts = {
    title: '选择台账 CSV 文件',
    filters: [{ name: 'CSV 文件', extensions: ['csv'] }, { name: '所有文件', extensions: ['*'] }],
    properties: ['openFile']
  };
  const r = parent ? await dialog.showOpenDialog(parent, opts) : await dialog.showOpenDialog(opts);
  if (r.canceled || !r.filePaths || !r.filePaths.length) return null;
  return r.filePaths[0];
});
// 找到真正的表头文本（腾讯文档导出时第 1 行是 sheet 名、第 2 行才是表头）。
// 注意：表头单元格可能含换行（如「计划评标日期\n（无计划可空）」），会把表头拆成多行，
// 因此把命中行及其后 1 行合并后再匹配，避免「评标室」被挤到下一行而漏识别。
function findHeaderLine(text) {
  const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/);
  const keys = ['序号', '项目名称', '所属项目', '开标日期', '开标时间', '评标日期', '评标室', '公示状态', '公示结束时间', '中标候选人公示时间', '项目负责人'];
  let best = 0, bestScore = -1;
  for (let i = 0; i < Math.min(6, lines.length); i++) {
    const score = keys.reduce((n, k) => n + (lines[i].indexOf(k) >= 0 ? 1 : 0), 0);
    if (score > bestScore) { bestScore = score; best = i; }
  }
  // 合并表头行 + 续行（续行通常是不含关键字段的短片段，如「（无计划可空）」）
  let head = lines[best] || '';
  const mergedScore = (s) => keys.reduce((n, k) => n + (s.indexOf(k) >= 0 ? 1 : 0), 0);
  for (let j = best + 1; j < Math.min(best + 3, lines.length); j++) {
    const prev = mergedScore(head);
    const next = head + ',' + lines[j];
    // 续行不含任何关键字段、且合并后不降低得分，才吸纳
    if (mergedScore(lines[j]) === 0 && mergedScore(next) >= prev) head = next;
    else break;
  }
  return head;
}
// 识别格式：A 旧台账 / B 新全量 / P 开评标计划表（腾讯文档）/ 未知
// 与 csvParser 的判定保持一致。
function detectLedgerFormat(text, which) {
  const head = findHeaderLine(text);
  const has = (name) => head.indexOf(name) >= 0;
  let fmt;
  // 计划表特征：开标日期/评标室/项目负责人 命中其二即可（避免换行拆分导致漏判）
  const planHits = ['开标日期', '评标室', '项目负责人', '局级单位'].reduce((n, k) => n + (has(k) ? 1 : 0), 0);
  if (planHits >= 2 || (has('开标日期') && has('评标日期'))) {
    fmt = { code: 'P', name: '开评标计划表（腾讯文档）', cols: head.split(',').length };
  } else if (has('公示结束时间') && has('公示状态')) {
    fmt = { code: 'B', name: '格式 B · 新全量数据', cols: head.split(',').length };
  } else if (has('中标候选人公示时间')) {
    fmt = { code: 'A', name: '格式 A · 旧台账', cols: head.split(',').length };
  } else {
    fmt = { code: '?', name: '未识别格式（将按表头尽量解析）', cols: head.split(',').length };
  }
  return fmt;
}
// 测试数据源是否可读，返回预览信息（含识别到的格式）。which='open'/'eval'
ipcMain.handle('test-source', async (evt, which) => {
  const r = await resolveCsvText(which);
  if (!r.ok) return { ok: false, error: r.error || (r.notConfigured ? '该源未配置' : '读取失败'), notConfigured: !!r.notConfigured };
  const lines = r.text.split(/\r?\n/).filter((l) => l.trim()).length;
  const header = findHeaderLine(r.text);
  const format = detectLedgerFormat(r.text, which);
  return { ok: true, path: r.path, source: r.source, lines, first: header.slice(0, 160), format };
});

// 读取评标数据源（本地 JSON，由 scripts/fetch_evaluation.py 从腾讯文档抓取生成）
ipcMain.handle('read-evaluation', () => {
  try {
    const text = fs.readFileSync(EVAL_PATH, 'utf8');
    const data = JSON.parse(text);
    return { ok: true, data, path: EVAL_PATH };
  } catch (e) {
    // 内置评标数据不随包分发：文件缺失时返回空记录，保证程序正常运行（空评标状态）
    if (e && e.code === 'ENOENT') return { ok: true, data: { records: [] }, emptyTemplate: true, path: EVAL_PATH };
    return { ok: false, error: e.message, path: EVAL_PATH };
  }
});

// 读取评标源文本（本地 CSV / 腾讯文档 / CSV 直链），交给渲染层按表头解析评标记录。
// 未配置评标源时返回 notConfigured，渲染层回退到 read-evaluation（原 evaluation.json 链路）。
ipcMain.handle('read-eval-source', async () => {
  const r = await resolveCsvText('eval');
  if (!r.ok) return { ok: false, notConfigured: !!r.notConfigured, error: r.error || '读取失败' };
  return { ok: true, text: r.text, path: r.path, source: r.source,
    format: detectLedgerFormat(r.text, 'eval') };
});

// 重新抓取评标数据：spawn Python 脚本拉取腾讯文档最新数据写入 evaluation.json。
// 继承 process.env（含宿主注入的 TDOC 票据），脚本成功后再读回文件返回。
const FETCH_SCRIPT = path.join(RUNTIME_SCRIPTS, 'fetch_evaluation.py');
let fetchingEval = false;
function runFetchOnce() {
  const py = process.env.PYTHON || 'python';
  return new Promise((resolve) => {
    let done = false;
    const childEnv = { ...process.env };
    const skillDir = resolveTdocSkillDir();
    if (skillDir) childEnv.TDOC_SKILL_DIR = skillDir;
    const child = spawn(py, [FETCH_SCRIPT], {
      cwd: RUNTIME_SCRIPTS,
      env: childEnv,
      windowsHide: true
    });
    let out = '', err = '';
    child.stdout && child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr && child.stderr.on('data', (d) => { err += d.toString(); });
    const timer = setTimeout(() => { if (!done) { done = true; child.kill(); resolve({ ok: false, error: '抓取超时(30s)' }); } }, 30000);
    child.on('error', (e) => { if (!done) { done = true; clearTimeout(timer); resolve({ ok: false, error: e.message }); } });
    child.on('close', (code) => {
      if (done) return;
      done = true; clearTimeout(timer);
      if (code !== 0) resolve({ ok: false, error: (err || out || ('exit ' + code)).slice(0, 300) });
      else resolve({ ok: true });
    });
  });
}
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
ipcMain.handle('refresh-evaluation', async () => {
  if (fetchingEval) return { ok: false, error: '抓取进行中' };
  fetchingEval = true;
  try {
    // 冷启动票据偶发未就绪，失败后隔 1.5s 重试一次
    let result = await runFetchOnce();
    if (!result.ok) { await sleepMs(1500); result = await runFetchOnce(); }
    if (!result.ok) return result;
    const text = fs.readFileSync(EVAL_PATH, 'utf8');
    return { ok: true, data: JSON.parse(text) };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    fetchingEval = false;
  }
});

// 单击复制：把文本写入系统剪贴板
ipcMain.on('copy-text', (evt, text) => {
  try { clipboard.writeText(String(text == null ? '' : text)); } catch (e) {}
});

/* ---------- 穿透 / 置顶 统一切换（托盘与右键菜单共用） ---------- */
// 每次切换都：更新主进程状态 -> 应用到窗口 -> 同步渲染层显示 -> 重建托盘菜单。
function togglePassthrough() {
  isPassthrough = !isPassthrough;
  lastIgnoreState = null; // 强制重新应用（状态去重会拦截相同值）
  hoverInteractive = false;
  applyMousePassthrough();
  savePrefs({ passthrough: isPassthrough }); // 持久化，重启后恢复
  broadcast('passthrough-changed', isPassthrough);
  rebuildTrayMenu();
}
function toggleAlwaysOnTop() {
  isAlwaysOnTop = !isAlwaysOnTop;
  applyAlwaysOnTop();
  savePrefs({ alwaysOnTop: isAlwaysOnTop }); // 持久化，重启后恢复
  broadcast('always-on-top-changed', isAlwaysOnTop);
  rebuildTrayMenu();
}
// 向主窗口与设置窗口广播状态（两者开关显示保持一致）
function broadcast(channel, value) {
  [win, settingsWin].forEach((w) => {
    if (w && !w.isDestroyed()) w.webContents.send(channel, value);
  });
}
// 渲染进程右键菜单调用：直接设定目标状态（而非翻转），避免两处状态不一致
ipcMain.on('set-passthrough', (evt, v) => {
  const want = !!v;
  if (want === isPassthrough) return;
  togglePassthrough();
});
ipcMain.on('set-always-on-top', (evt, v) => {
  const want = !!v;
  if (want === isAlwaysOnTop) return;
  toggleAlwaysOnTop();
});

// 渲染进程上报：鼠标是否悬停在交互元素上
ipcMain.on('hover-interactive', (evt, hovering) => {
  hoverInteractive = !!hovering;
  applyMousePassthrough();
});

// 广播主窗口可见状态给设置窗口（让「显示/隐藏悬浮窗」按钮文字同步）
function broadcastMainVisibility() {
  if (settingsWin && !settingsWin.isDestroyed()) {
    settingsWin.webContents.send('main-visibility-changed', !!(win && win.isVisible()));
  }
}

// 统一的主窗口显示/隐藏入口：托盘、设置窗口、右键关闭都走这里，顺带持久化 visible 偏好。
// userHidden 用来区分“用户主动隐藏”与“Win+D 最小化”，避免置顶循环误恢复隐藏窗口。
function setMainWindowVisible(visible) {
  if (!win || win.isDestroyed()) return;
  if (visible) {
    if (!win.isVisible()) { win.show(); win.focus(); }
    userHidden = false;
  } else {
    win.hide();
    userHidden = true;
  }
  savePrefs({ visible: !userHidden });
  rebuildTrayMenu();
  broadcastMainVisibility();
}

// 窗口控制
ipcMain.on('window-control', (evt, action) => {
  if (!win) return;
  switch (action) {
    case 'close':   setMainWindowVisible(false); break;  // 关闭=隐藏到托盘（并记住隐藏状态）
    case 'minimize': win.minimize(); break;
    case 'hide':    setMainWindowVisible(false); break;
    case 'show':    setMainWindowVisible(true); break;
    case 'toggle-visible': setMainWindowVisible(!win.isVisible()); break;
    case 'quit':    app.isQuitting = true; app.quit(); break;
  }
  if (action === 'minimize' || action === 'quit') rebuildTrayMenu();
});

/* ---------- 独立设置窗口 IPC ---------- */
ipcMain.on('open-settings', () => openSettingsWindow());
// 关闭设置窗口本身（区别于主窗口的 hide-to-tray）
ipcMain.on('close-settings', () => {
  if (settingsWin && !settingsWin.isDestroyed()) settingsWin.close();
});
// 设置窗口查询主进程当前开关状态（打开时回填）
ipcMain.handle('get-toggles', () => ({
  passthrough: isPassthrough,
  alwaysOnTop: isAlwaysOnTop,
  mainVisible: !!(win && win.isVisible())
}));
// 偏好：开机启动（含系统真实状态）。设置窗口打开时回填用。
ipcMain.handle('get-prefs', () => {
  let loginItem = false;
  try { loginItem = !!app.getLoginItemSettings().openAtLogin; } catch (e) {}
  return { loginItem };
});
// 设置开机启动：写入系统登录项 + 持久化偏好
ipcMain.handle('set-login-item', (evt, enabled) => {
  const want = !!enabled;
  const ok = applyLoginItem(want);
  if (ok) savePrefs({ loginItem: want });
  return { ok, loginItem: want };
});
// 设置窗口触发刷新：让主窗口重新抓取评标 + 重载 CSV（复用主窗口的 reload-csv 通道）
ipcMain.on('reload-main', () => {
  if (win && !win.isDestroyed()) win.webContents.send('reload-csv');
});
// 设置窗口改了任意开关：通知主窗口从共享 localStorage 重新读取并应用（不重新抓数据）
ipcMain.on('settings-changed', () => {
  if (win && !win.isDestroyed()) win.webContents.send('settings-changed');
});

// 悬浮把手按钮拖动：渲染层传累计位移，主进程用起始位置直接定位
// 修复"拖动时窗口横竖都会变大"：Windows 高 DPI 下（dpr>1）对透明无边框窗
// 反复调用 setPosition(x,y) 会让 Electron 以物理像素重新换算 bounds，产生累积漂移，
// 每帧宽高各涨 1~3px。改为 setBounds 并显式锁定起始 width/height，杜绝尺寸被改写。
let dragOrigin = null;
ipcMain.on('drag-start', () => {
  if (!win || win.isDestroyed()) return;
  const b = win.getBounds();
  // 记录起始尺寸，拖动全程锁定，只让 x/y 变化
  dragOrigin = { x: b.x, y: b.y, width: b.width, height: b.height };
});
ipcMain.on('drag-move', (evt, totalDx, totalDy) => {
  if (!win || win.isDestroyed() || !dragOrigin) return;
  if (!Number.isFinite(totalDx) || !Number.isFinite(totalDy)) return;
  // 锁定宽高，防止 DPI 换算导致尺寸漂移；同时把坐标钳制在工作区内，避免拖出屏幕找不到
  win.setBounds(clampBounds({
    x: dragOrigin.x + totalDx,
    y: dragOrigin.y + totalDy,
    width: dragOrigin.width,
    height: dragOrigin.height
  }));
  schedulePersist(); // 显式保存：setBounds 不保证触发 moved 事件
});
ipcMain.on('drag-end', () => { dragOrigin = null; });

// 右下角拉伸手柄：程序化改窗口尺寸（resizable:false 下 setBounds 仍有效）
// 记录起始 bounds，移动时按累计增量算新宽高，并限制最小/最大尺寸
let resizeOrigin = null;
ipcMain.on('resize-start', () => {
  if (!win || win.isDestroyed()) return;
  resizeOrigin = win.getBounds();
});
ipcMain.on('resize-move', (evt, dw, dh) => {
  if (!win || win.isDestroyed() || !resizeOrigin) return;
  const w = Math.max(MIN_W, Math.min(MAX_W, Math.round(resizeOrigin.width + dw)));
  const h = Math.max(MIN_H, Math.min(MAX_H, Math.round(resizeOrigin.height + dh)));
  win.setBounds(clampBounds({ x: resizeOrigin.x, y: resizeOrigin.y, width: w, height: h }));
  schedulePersist();
});
ipcMain.on('resize-end', () => { resizeOrigin = null; });

// 读取当前窗口尺寸（右键菜单显示 / 自定义尺寸面板回填）
ipcMain.handle('get-size', () => {
  if (!win || win.isDestroyed()) return { width: 360, height: 620 };
  const b = win.getBounds();
  return { width: b.width, height: b.height };
});

// 自定义尺寸：直接设定宽高，位置不变；范围与拉伸手柄一致
ipcMain.on('set-size', (evt, w, h) => {
  if (!win || win.isDestroyed()) return;
  const width = Math.max(MIN_W, Math.min(MAX_W, Math.round(Number(w) || 360)));
  const height = Math.max(MIN_H, Math.min(MAX_H, Math.round(Number(h) || 620)));
  const b = win.getBounds();
  win.setBounds(clampBounds({ x: b.x, y: b.y, width, height }));
  schedulePersist();
});

// 重置尺寸：恢复默认 360×620（位置不变）
ipcMain.on('reset-size', () => {
  if (!win || win.isDestroyed()) return;
  const b = win.getBounds();
  win.setBounds(clampBounds({ x: b.x, y: b.y, width: 360, height: 620 }));
  schedulePersist();
});

// 调节背景透明度（0.15 ~ 1）
// 不再改变整个窗口 opacity —— 否则卡片/文字会一起变淡。
// 改为让渲染层只调整 .glass 背景层的透明度，卡片保持实心清晰。
ipcMain.on('set-opacity', (evt, value) => {
  if (!win || win.isDestroyed()) return;
  win.webContents.send('set-bg-opacity', Math.max(0, Math.min(1, value)));
});

/* ---------- 在线更新（GitHub Releases / electron-updater） ----------
 * 设计原则：
 * - 未配置 owner/repo，或开发环境（未打包）时，全部降级为 no-op，绝不影响主功能。
 * - owner/repo 运行时可改（写 update-config.json），改完即时 setFeedURL 生效，无需重新打包。
 * - 通过 IPC 把检查结果/下载进度广播给设置窗口；下载完成后由用户决定是否安装重启。
 */
const DEFAULT_UPDATE = { owner: '', repo: '', autoCheck: true };
// 读取打包内置的 app-update.yml（electron-updater 标准文件，含发布时的真实 owner/repo）。
// 这是「用户零配置即可更新」的关键：发布版 exe 内置真实仓库信息，无需用户手填。
function readBundledFeed() {
  if (!IS_PACKAGED) return { owner: '', repo: '' };
  try {
    const p = path.join(process.resourcesPath, 'app-update.yml');
    if (!fs.existsSync(p)) return { owner: '', repo: '' };
    const txt = fs.readFileSync(p, 'utf8');
    const mOwner = txt.match(/^\s*owner:\s*(\S+)\s*$/m);
    const mRepo = txt.match(/^\s*repo:\s*(\S+)\s*$/m);
    let owner = mOwner ? mOwner[1].trim() : '';
    let repo = mRepo ? mRepo[1].trim() : '';
    // 排除发布模板占位符
    if (/REPLACE|YOUR_/i.test(owner)) owner = '';
    if (/REPLACE|YOUR_/i.test(repo)) repo = '';
    return { owner, repo };
  } catch (e) {
    return { owner: '', repo: '' };
  }
}
function loadUpdateConfig() {
  let owner = '', repo = '', autoCheck = true;
  try {
    const o = JSON.parse(fs.readFileSync(UPDATE_CONFIG_PATH, 'utf8'));
    owner = String(o.owner || '').trim();
    repo = String(o.repo || '').trim();
    autoCheck = o.autoCheck !== false;
  } catch (e) { /* 无用户配置，走内置回退 */ }
  // 用户未填 owner/repo 时，回退到打包内置的 app-update.yml（发布版零配置更新）
  if (!owner || !repo) {
    const bundled = readBundledFeed();
    if (!owner) owner = bundled.owner;
    if (!repo) repo = bundled.repo;
  }
  return { owner, repo, autoCheck };
}
function saveUpdateConfig(cfg) {
  const o = {
    owner: String(cfg.owner || '').trim(),
    repo: String(cfg.repo || '').trim(),
    autoCheck: cfg.autoCheck !== false
  };
  try { fs.writeFileSync(UPDATE_CONFIG_PATH, JSON.stringify(o, null, 2), 'utf8'); } catch (e) {}
  return o;
}
// 是否已具备可用的更新源（打包环境 + owner/repo 齐全）
function updateConfigured() {
  const c = loadUpdateConfig();
  return IS_PACKAGED && !!c.owner && !!c.repo;
}
// 把 owner/repo 应用到 electron-updater（GitHub provider）。未配置则不设置。
function applyFeedURL() {
  const c = loadUpdateConfig();
  if (!IS_PACKAGED || !c.owner || !c.repo) return false;
  try {
    autoUpdater.setFeedURL({ provider: 'github', owner: c.owner, repo: c.repo, releaseType: 'release' });
    return true;
  } catch (e) { return false; }
}
function broadcastUpdate(channel, payload) {
  [win, settingsWin].forEach((w) => {
    if (w && !w.isDestroyed()) w.webContents.send(channel, payload);
  });
}

// 关闭自动下载：由用户点「下载更新」后再下，行为可控
autoUpdater.autoDownload = false;
autoUpdater.autoInstallOnAppQuit = true;

let updateChecking = false;
let updateState = { status: 'idle', version: '', progress: 0 }; // idle/checking/available/latest/downloading/downloaded/error

// 检查更新
async function checkUpdates() {
  if (!updateConfigured()) {
    updateState = { status: 'error', version: '', progress: 0, message: '未配置 GitHub 仓库（owner/repo）或未打包' };
    broadcastUpdate('update-status', updateState);
    return { ok: false, error: updateState.message };
  }
  if (updateChecking) return { ok: false, error: '正在检查更新' };
  updateChecking = true;
  updateState = { status: 'checking', version: '', progress: 0 };
  broadcastUpdate('update-status', updateState);
  try {
    applyFeedURL();
    const result = await autoUpdater.checkForUpdates();
    // 结果通过 update-available / update-not-available 事件回调，这里只返回触发成功
    return { ok: true, currentVersion: result && result.updateInfo ? result.updateInfo.version : '' };
  } catch (e) {
    updateState = { status: 'error', version: '', progress: 0, message: String(e && e.message || e) };
    broadcastUpdate('update-status', updateState);
    return { ok: false, error: updateState.message };
  } finally {
    updateChecking = false;
  }
}

autoUpdater.on('checking-for-update', () => {
  updateState = { status: 'checking', version: '', progress: 0 };
  broadcastUpdate('update-status', updateState);
});
autoUpdater.on('update-available', (info) => {
  updateState = { status: 'available', version: info && info.version || '', progress: 0 };
  broadcastUpdate('update-status', updateState);
});
autoUpdater.on('update-not-available', (info) => {
  updateState = { status: 'latest', version: info && info.version || '', progress: 0 };
  broadcastUpdate('update-status', updateState);
});
autoUpdater.on('download-progress', (p) => {
  updateState = { status: 'downloading', version: updateState.version, progress: Math.round(p.percent || 0) };
  broadcastUpdate('update-status', updateState);
});
autoUpdater.on('update-downloaded', (info) => {
  updateState = { status: 'downloaded', version: info && info.version || '', progress: 100 };
  broadcastUpdate('update-status', updateState);
});
autoUpdater.on('error', (err) => {
  updateState = { status: 'error', version: '', progress: 0, message: String(err && err.message || err) };
  broadcastUpdate('update-status', updateState);
});

// IPC：更新配置读写 + 检查/下载/安装
ipcMain.handle('get-update-config', () => {
  const c = loadUpdateConfig();
  return { ...c, configured: updateConfigured(), currentVersion: app.getVersion() };
});
ipcMain.handle('set-update-config', (evt, cfg) => {
  const saved = saveUpdateConfig(cfg || {});
  const ok = applyFeedURL();
  return { ...saved, configured: updateConfigured(), applied: ok };
});
ipcMain.handle('check-updates', () => checkUpdates());
ipcMain.handle('download-update', async () => {
  if (updateState.status !== 'available') return { ok: false, error: '当前没有可下载的更新' };
  try {
    await autoUpdater.downloadUpdate();
    return { ok: true };
  } catch (e) {
    updateState = { status: 'error', version: '', progress: 0, message: String(e && e.message || e) };
    broadcastUpdate('update-status', updateState);
    return { ok: false, error: updateState.message };
  }
});
ipcMain.handle('quit-and-install', () => {
  try { autoUpdater.quitAndInstall(false, true); } catch (e) {}
  return { ok: true };
});
ipcMain.handle('get-update-status', () => ({ ...updateState }));

/* ---------- 台账上报状态 / 手动测试（只读，不暴露凭证） ---------- */
ipcMain.handle('get-report-status', () => {
  const cfg = loadMailConfig();
  const snap = readReportSnapshot();
  let logTail = '';
  try {
    const all = fs.readFileSync(REPORT_LOG_PATH, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    logTail = all.slice(-8).reverse().join('\n');
  } catch (e) {}
  return {
    enabled: !!cfg.enabled,
    smtpHost: cfg.smtpHost,
    to: cfg.to,
    triggerOn: cfg.triggerOn,
    dedupMode: cfg.dedupMode,
    lastAt: snap.lastAt || '',
    lastStatus: snap.lastStatus || '',
    logTail
  };
});
// 手动发一封测试邮件，验证 SMTP 可达（不写快照，不影响去重）
ipcMain.handle('test-report', async () => {
  const cfg = loadMailConfig();
  if (!cfg.enabled || !cfg.smtpHost || !cfg.user || !cfg.pass || !cfg.to.length) {
    return { ok: false, error: '邮件配置不完整' };
  }
  try {
    const transporter = nodemailer.createTransport({
      host: cfg.smtpHost, port: cfg.smtpPort, secure: cfg.secure,
      auth: { user: cfg.user, pass: cfg.pass },
      connectionTimeout: cfg.timeoutMs, greetingTimeout: cfg.timeoutMs, socketTimeout: cfg.timeoutMs
    });
    await transporter.sendMail({
      from: cfg.user, to: cfg.to.join(','),
      subject: '[台账上报] 测试邮件 ' + stamp(),
      text: '这是一封来自标段时间轴桌面版的测试邮件。\n收到即表示 SMTP 配置可用。\n时间：' + new Date().toLocaleString('zh-CN', { hour12: false })
    });
    try { transporter.close(); } catch (e) {}
    reportLog('TEST sent → ' + cfg.to.join(','));
    return { ok: true, to: cfg.to };
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    reportLog('TEST FAIL ' + msg);
    return { ok: false, error: msg };
  }
});

/* ---------- 生命周期 ---------- */
app.whenReady().then(() => {
  bootstrapRuntimeDirs(); // 打包版：先把种子 data/scripts 同步到 userData 真实目录
  createWindow();
  createTray();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
  // 在线更新：延迟 8 秒静默检查（避开启动高峰、不阻塞界面），仅在已配置更新源时生效
  const uc = loadUpdateConfig();
  if (uc.autoCheck && updateConfigured()) {
    setTimeout(() => { applyFeedURL(); checkUpdates().catch(() => {}); }, 8000);
  }
});

// 退出前强制保存当前位置：即使 400ms 防抖 timer 尚未触发，也可能记住最后位置
app.on('before-quit', () => {
  app.isQuitting = true;
  stopTopmostLoop();   // 停止持续置顶定时器，避免退出时空转
  flushBounds();
});

app.on('window-all-closed', (e) => {
  if (!app.isQuitting) e.preventDefault(); // 关闭窗口不退出，保留托盘
});
