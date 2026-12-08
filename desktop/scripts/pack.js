/**
 * Electron 打包脚本（替代已废弃的 `--electron-dist` 参数）
 *
 * @electron/packager 20.x 移除了 `electronDist` 选项，只支持 `electronZipDir`
 * 或联网下载。本机 TLS 链不完整时联网下载会直接 `fetch failed`，
 * 因此这里优先复用本地已解压的 Electron 发行版目录生成缓存 zip，
 * 找不到本地来源才回落到官方下载。
 *
 * 用法：npm run pack（在 desktop/ 下）
 * 可用环境变量覆盖：ELECTRON_ZIP_DIR 指定包含 electron-v<ver>-win32-x64.zip 的目录
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { packager } = require('@electron/packager');

const DESKTOP = path.join(__dirname, '..');
const ROOT = path.join(DESKTOP, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(DESKTOP, 'package.json'), 'utf8'));

const PLATFORM = 'win32';
const ARCH = 'x64';
const ZIP_NAME = (version) => `electron-v${version}-${PLATFORM}-${ARCH}.zip`;

function electronVersion() {
  const manifest = path.join(DESKTOP, 'node_modules', 'electron', 'package.json');
  if (!fs.existsSync(manifest)) {
    throw new Error('未找到 node_modules/electron，请先执行: cd desktop && npm install');
  }
  return JSON.parse(fs.readFileSync(manifest, 'utf8')).version;
}

/** 在若干候选目录中查找已存在的 Electron 缓存 zip */
function findCachedZip(version) {
  const name = ZIP_NAME(version);
  const roots = [
    process.env.ELECTRON_ZIP_DIR,
    path.join(ROOT, '.electron-cache'),
    path.join(os.homedir(), 'AppData', 'Local', 'electron', 'Cache'),
    path.join(os.homedir(), 'AppData', 'Local', 'electron-builder', 'Cache'),
  ].filter(Boolean);

  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    const direct = path.join(root, name);
    if (fs.existsSync(direct)) return root;
    // electron 的缓存是哈希子目录结构，向下找一层
    let entries = [];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const nested = path.join(root, entry.name, name);
      if (fs.existsSync(nested)) return path.join(root, entry.name);
    }
  }
  return null;
}

async function main() {
  const version = electronVersion();
  console.log(`📦 打包 TokenView v${pkg.version}（Electron ${version} ${PLATFORM}-${ARCH}）`);

  const options = {
    dir: 'app',
    name: 'TokenView',
    platform: PLATFORM,
    arch: ARCH,
    out: 'release',
    icon: path.join('assets', 'tokenview.ico'),
    overwrite: true,
    appVersion: pkg.version,
    appBundleId: 'com.tokenview.dashboard',
    electronVersion: version,
  };

  const zipDir = findCachedZip(version);
  if (zipDir) {
    options.electronZipDir = zipDir;
    console.log(`   复用本地 Electron 缓存：${zipDir}`);
  } else {
    console.log('   未找到本地 Electron 缓存，将尝试官方下载');
  }

  const out = await packager(options);
  console.log(`✅ 打包完成：${out.join(', ')}`);
}

main().catch((err) => {
  console.error('❌ 打包失败：', err && err.message);
  if (!findCachedZipSafe()) {
    console.error(
      '   本机未找到 Electron 缓存 zip，且联网下载可能因 TLS 证书链失败。\n' +
        '   解决方式：把 electron-v<版本>-win32-x64.zip 放到 desktop/.electron-cache/，' +
        '   或用 ELECTRON_ZIP_DIR 指向已缓存目录。'
    );
  }
  process.exit(1);
});

function findCachedZipSafe() {
  try {
    return findCachedZip(electronVersion());
  } catch {
    return null;
  }
}
