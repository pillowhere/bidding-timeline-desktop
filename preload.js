/**
 * 预加载脚本：在主进程与渲染进程之间建立安全桥
 * 只暴露必要 API，渲染进程不直接访问 Node
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktopAPI', {
  // 读取本地 CSV 文本（开标源）
  readCsv: () => ipcRenderer.invoke('read-csv'),
  // 读取评标源文本（本地 CSV / 腾讯文档 / 直链），未配置时回退原 evaluation.json
  readEvalSource: () => ipcRenderer.invoke('read-eval-source'),
  // 读取评标数据源（本地 JSON）
  readEvaluation: () => ipcRenderer.invoke('read-evaluation'),
  refreshEvaluation: () => ipcRenderer.invoke('refresh-evaluation'),
  // 单击复制：写入系统剪贴板
  copyText: (text) => ipcRenderer.send('copy-text', text),
  // 鼠标穿透：设定目标状态（主进程统一处理并同步）
  setPassthrough: (v) => ipcRenderer.send('set-passthrough', v),
  // 窗口置顶：设定目标状态
  setAlwaysOnTop: (v) => ipcRenderer.send('set-always-on-top', v),
  // 监听主进程下发的穿透/置顶状态变化（托盘切换时同步右键菜单显示）
  onPassthroughChanged: (cb) => ipcRenderer.on('passthrough-changed', (e, v) => cb(v)),
  onAlwaysOnTopChanged: (cb) => ipcRenderer.on('always-on-top-changed', (e, v) => cb(v)),
  // 上报鼠标是否悬停在交互元素上（用于智能穿透）
  hoverInteractive: (hovering) => ipcRenderer.send('hover-interactive', hovering),
  // 窗口控制
  windowControl: (action) => ipcRenderer.send('window-control', action),
  // 悬浮把手拖动（累计位移，配合 rAF 节流；拖动开始/结束各通知一次）
  dragStart: () => ipcRenderer.send('drag-start'),
  dragMove: (totalDx, totalDy) => ipcRenderer.send('drag-move', totalDx, totalDy),
  dragEnd: () => ipcRenderer.send('drag-end'),
  // 右下角拉伸手柄（累计位移，rAF 节流）
  resizeStart: () => ipcRenderer.send('resize-start'),
  resizeMove: (totalDx, totalDy) => ipcRenderer.send('resize-move', totalDx, totalDy),
  resizeEnd: () => ipcRenderer.send('resize-end'),
  getSize: () => ipcRenderer.invoke('get-size'),
  setSize: (w, h) => ipcRenderer.send('set-size', w, h),
  resetSize: () => ipcRenderer.send('reset-size'),
  // 背景透明度（主进程可能主动下发，如托盘/快捷键）
  setOpacity: (value) => ipcRenderer.send('set-opacity', value),
  onBgOpacity: (callback) => ipcRenderer.on('set-bg-opacity', (e, v) => callback(v)),
  // 监听主进程发来的重新载入指令
  onReloadCsv: (callback) => ipcRenderer.on('reload-csv', callback),

  /* ---------- 独立设置窗口 ---------- */
  // 主窗口：双击拖动块打开设置窗口
  openSettings: () => ipcRenderer.send('open-settings'),
  // 设置窗口：关闭自身
  closeSettings: () => ipcRenderer.send('close-settings'),
  // 设置窗口：读取主进程当前开关状态（穿透/置顶）
  getToggles: () => ipcRenderer.invoke('get-toggles'),
  // 设置窗口：读取偏好（开机启动）
  getPrefs: () => ipcRenderer.invoke('get-prefs'),
  // 设置窗口：设置开机启动（写入系统登录项 + 持久化）
  setLoginItem: (enabled) => ipcRenderer.invoke('set-login-item', enabled),
  // 设置窗口：触发主窗口刷新（评标抓取 + CSV 重载）
  reloadMain: () => ipcRenderer.send('reload-main'),
  // 设置窗口：通知主窗口设置已变更（从共享 localStorage 重新读取）
  notifySettingsChanged: () => ipcRenderer.send('settings-changed'),
  // 主窗口：监听设置变更
  onSettingsChanged: (callback) => ipcRenderer.on('settings-changed', callback),
  // 设置窗口：监听主窗口显示/隐藏状态变化（托盘或设置窗口切换时同步按钮文字）
  onMainVisibilityChanged: (callback) => ipcRenderer.on('main-visibility-changed', (e, v) => callback(v)),

  /* ---------- 数据来源配置 ---------- */
  getSourceConfig: () => ipcRenderer.invoke('get-source-config'),
  setSourceConfig: (cfg) => ipcRenderer.invoke('set-source-config', cfg),
  pickCsvFile: () => ipcRenderer.invoke('pick-csv-file'),
  testSource: (which) => ipcRenderer.invoke('test-source', which),
  // 网络代理配置（设置窗口可编辑，保存后立即生效）
  getProxyConfig: () => ipcRenderer.invoke('get-proxy-config'),
  setProxyConfig: (cfg) => ipcRenderer.invoke('set-proxy-config', cfg),
  // 代理费计算配置（设置窗口可编辑，保存后主窗口重新计算）
  getFeeConfig: () => ipcRenderer.invoke('get-fee-config'),
  setFeeConfig: (cfg) => ipcRenderer.invoke('set-fee-config', cfg),

  /* ---------- 台账自动上报 ---------- */
  getReportStatus: () => ipcRenderer.invoke('get-report-status'),
  testReport: () => ipcRenderer.invoke('test-report'),

  /* ---------- 在线更新 ---------- */
  getUpdateConfig: () => ipcRenderer.invoke('get-update-config'),
  setUpdateConfig: (cfg) => ipcRenderer.invoke('set-update-config', cfg),
  checkUpdates: () => ipcRenderer.invoke('check-updates'),
  downloadUpdate: () => ipcRenderer.invoke('download-update'),
  quitAndInstall: () => ipcRenderer.invoke('quit-and-install'),
  getUpdateStatus: () => ipcRenderer.invoke('get-update-status'),
  onUpdateStatus: (cb) => ipcRenderer.on('update-status', (e, v) => cb(v))
});
