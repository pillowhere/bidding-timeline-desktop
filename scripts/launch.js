/**
 * 启动器：清除 ELECTRON_RUN_AS_NODE 后拉起 Electron
 * 某些环境（如 IDE 内置终端）会注入 ELECTRON_RUN_AS_NODE=1，
 * 导致 electron.exe 以纯 Node 模式运行，ipcMain/app 等 API 全部为 undefined。
 * 这里显式删除该变量，保证 Electron 以 GUI 模式启动。
 */
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const electronPath = require('electron'); // electron 包导出的是 electron.exe 路径

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const args = process.argv.slice(2); // --dev 等参数
const child = spawn(electronPath, [path.join(__dirname, '..'), ...args], {
  env,
  stdio: 'inherit',
  windowsHide: false
});

child.on('close', (code) => process.exit(code == null ? 0 : code));
child.on('error', (err) => {
  console.error('启动 Electron 失败:', err.message);
  process.exit(1);
});
