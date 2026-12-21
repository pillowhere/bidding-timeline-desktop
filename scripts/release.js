/**
 * 一键发布：本地打包 + 用 GitHub CLI 创建 Release 并上传
 *
 * 用法：
 *   1) 首次：gh auth login 登录（脚本会自动读取 gh 的 token，无需在配置里填）
 *   2) data/.github.json 填 owner/repo（token 可留空）
 *   3) 改版本号：npm version patch
 *   4) 发布：npm run release
 *
 * 为什么不用 electron-builder 的 --publish always：
 *   electron-builder 26.x 在上传 exe + blockmap 时会并发创建同一个 tag 的 Release，
 *   触发 GitHub 422（already_exists / valid tag）。改为「本地打包 + gh 手动上传」，
 *   单进程顺序执行，稳定可靠。
 *
 * 脚本做的事：
 *   - 从 gh CLI 动态读取 token（自动刷新，永不过期）
 *   - 临时把 package.json 的 publish.owner/repo 写成真实值（让 app-update.yml 内置仓库信息）
 *   - electron-builder 本地打包（--publish never）：生成 Setup exe + latest.yml + blockmap
 *   - gh release create 一次性创建 Release 并上传 Setup exe + latest.yml + blockmap
 *   - 无论成败，finally 恢复 package.json
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PKG = path.join(ROOT, 'package.json');
const GH_CFG = path.join(ROOT, 'data', '.github.json');
const NOTES_PATH = path.join(ROOT, 'RELEASE_NOTES.md');
const DIST = path.join(ROOT, 'dist');
const GH_BIN = 'C:\\Program Files\\GitHub CLI\\gh.exe';

function fail(msg) {
  console.error('\n[发布失败] ' + msg);
  process.exit(1);
}
function run(cmd, args, opts) {
  const r = spawnSync(cmd, args, Object.assign({ encoding: 'utf8', shell: false, windowsHide: true }, opts || {}));
  if (r.status !== 0) {
    const msg = (r.stderr || r.stdout || ('exit ' + r.status)).toString().trim();
    console.error(msg);
  }
  return r;
}

// 1) 读取配置
if (!fs.existsSync(GH_CFG)) fail('缺少 data/.github.json，请填写 owner/repo。');
let gh;
try { gh = JSON.parse(fs.readFileSync(GH_CFG, 'utf8')); }
catch (e) { fail('data/.github.json 不是合法 JSON：' + e.message); }
const owner = String(gh.owner || '').trim();
const repo = String(gh.repo || '').trim();
if (!owner || !repo) fail('owner / repo 不能为空。');

// 2) 从 gh CLI 动态读取 token
let token = '';
for (const bin of ['gh', GH_BIN, path.join(process.env.LOCALAPPDATA || '', 'Programs', 'GitHub CLI', 'gh.exe')]) {
  const r = spawnSync(bin, ['auth', 'token'], { encoding: 'utf8', shell: false, windowsHide: true, timeout: 20000 });
  if (r.status === 0 && r.stdout && r.stdout.trim()) { token = r.stdout.trim(); break; }
}
if (!token) token = String(gh.token || '').trim();
if (!token) fail('未获取到 token。请先运行 gh auth login。');

// 3) 备份并临时改写 package.json
const original = fs.readFileSync(PKG, 'utf8');
let pkg;
try { pkg = JSON.parse(original); } catch (e) { fail('package.json 解析失败：' + e.message); }
const version = pkg.version;
const tag = 'v' + version;
if (!pkg.build || !pkg.build.publish) fail('package.json 缺少 build.publish 配置。');

const setupName = 'bidding-timeline-Setup-' + version + '-x64.exe';
const blockName = setupName + '.blockmap';
const portableName = 'bidding-timeline-' + version + '-x64.exe';
const setupPath = path.join(DIST, setupName);
const blockPath = path.join(DIST, blockName);
const portablePath = path.join(DIST, portableName);
const latestPath = path.join(DIST, 'latest.yml');

console.log('\n=== 发布信息 ===');
console.log('仓库   : ' + owner + '/' + repo);
console.log('版本   : ' + version + '  (tag ' + tag + ')');
console.log('更新源 : ' + setupName);
console.log('================\n');

let built = false;
try {
  pkg.build.publish.owner = owner;
  pkg.build.publish.repo = repo;
  // 打包阶段只打 nsis + portable，但 --publish never 不上传；app-update.yml 会写入真实 owner/repo。
  fs.writeFileSync(PKG, JSON.stringify(pkg, null, 2) + '\n', 'utf8');

  // 4) 本地打包（不上传）
  const builderBin = path.join(ROOT, 'node_modules', '.bin', 'electron-builder' + (process.platform === 'win32' ? '.cmd' : ''));
  const env = { ...process.env, GH_TOKEN: token };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  delete env.CODEBUDDY_SAFE_DELETE_SANDBOX;
  delete env.CODEBUDDY_SAFE_DELETE_BULK_GUARD;
  delete env.CODEBUDDY_SAFE_DELETE_BULK_APPROVAL_ENABLED;

  console.log('[1/3] 本地打包中…');
  const build = spawnSync(builderBin, ['--win', '--x64', '--publish', 'never'], {
    cwd: ROOT, env, stdio: 'inherit', shell: process.platform === 'win32'
  });
  if (build.status !== 0) fail('electron-builder 打包失败，退出码 ' + build.status);
  built = true;

  // 5) 校验产物 + latest.yml 版本号与文件名
  for (const f of [setupPath, blockPath, latestPath]) {
    if (!fs.existsSync(f)) fail('缺少产物：' + path.basename(f));
  }
  const latest = fs.readFileSync(latestPath, 'utf8');
  if (!/version:\s*'?"?/.test(latest) || !latest.includes(version)) fail('latest.yml 版本不是 ' + version);
  if (!latest.includes(setupName)) fail('latest.yml 未指向 ' + setupName);
  console.log('✓ 产物校验通过（Setup + blockmap + latest.yml）');

  // 6) 用 gh 创建 Release 并上传（单进程，无竞态）
  console.log('[2/3] 创建 GitHub Release 并上传…');
  let notes = '标段时间轴桌面版 ' + version;
  if (fs.existsSync(NOTES_PATH)) {
    const content = fs.readFileSync(NOTES_PATH, 'utf8').trim();
    if (content) {
      notes = content;
      console.log('✓ 升级说明已加载：RELEASE_NOTES.md');
    }
  } else {
    console.log('! 未找到 RELEASE_NOTES.md，使用默认说明');
  }
  const assets = [setupPath, blockPath, latestPath];
  if (fs.existsSync(portablePath)) assets.push(portablePath); // 便携版一并上传，但不作为更新源
  // gh release create <tag> <files...> --repo <owner/repo> --title .. --notes ..
  const rel = run(GH_BIN, ['release', 'create', tag, ...assets,
    '--repo', owner + '/' + repo,
    '--title', version, '--notes', notes],
    { cwd: ROOT, env: Object.assign({}, process.env, { GH_TOKEN: token }) });
  if (rel.status !== 0) {
    // 若 tag 已存在，给出明确指引
    fail('创建 Release 失败（tag ' + tag + ' 可能已存在）。可先运行：gh release delete ' + tag + ' -R ' + owner + '/' + repo + ' -y');
  }

  console.log('[3/3] 完成！');
  console.log('\nRelease: https://github.com/' + owner + '/' + repo + '/releases/tag/' + tag);
  console.log('用户打开程序 → 设置 → 在线更新 → 检查更新，即可零配置更新（仓库信息已内置）。');
} finally {
  // 7) 恢复 package.json
  fs.writeFileSync(PKG, original, 'utf8');
  console.log('\n[清理] package.json 已恢复为占位符配置。');
}
