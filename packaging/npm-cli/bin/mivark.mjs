#!/usr/bin/env node
// Mivark CLI launcher responsibilities:
//   --version / --help without starting the GUI
//   platform resolution → optional platform package → payload verification
//   macOS: unpack .app.zip into a versioned cache, codesign check, `open -a`
//   Windows: spawn the precompiled Mivark.exe directly
// The CLI NEVER downloads anything from the network.
import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { launchDetached, prepareMacCache, runChecked, sha256File } from './runtime.mjs';

const {
  name: cliName,
  version: CLI_VERSION,
  optionalDependencies,
} = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const fail = (msg, code = 1) => {
  console.error(`mivark: ${msg}`);
  process.exit(code);
};

const args = process.argv.slice(2);
const flagArgs = args.slice(0, args.indexOf('--') < 0 ? args.length : args.indexOf('--'));

if (flagArgs.includes('--help') || flagArgs.includes('-h')) {
  console.log(`mivark ${CLI_VERSION} — Mivark 桌面应用启动器

用法:
  mivark [--version] [--help]
  mivark <文件或文件夹路径...>  启动/聚焦 Mivark 并打开指定路径

说明:
  - npm 包只负责启动预编译的桌面程序;不包含也不执行 Rust 编译。
  - 首次运行会把平台包内的应用解包到本地缓存目录(macOS),之后离线可用。
  - 支持 --ignore-scripts 安装；不要使用 --omit=optional，否则可能缺少平台包。`);
  process.exit(0);
}

if (flagArgs.includes('--version') || flagArgs.includes('-V')) {
  // Keep --version offline and cheap: report the CLI version; the desktop
  // bundle version is verified at launch time against the payload manifest.
  console.log(`mivark ${CLI_VERSION}`);
  process.exit(0);
}

// ---------- platform resolution ----------
const platform = process.platform; // darwin | win32 | ...
const arch = process.arch; // arm64 | x64
const key = `${platform}-${arch}`;
const pkgName = Object.keys(optionalDependencies).find((name) => name.endsWith(`/mivark-${key}`));
if (!pkgName) {
  fail(`不支持的平台 ${key}。支持: darwin-arm64, darwin-x64, win32-x64。`, 1);
}

// Resolve the platform package robustly: normal install layout first
// (relative to this file), then the invoking cwd (covers file:/symlinked
// development installs where import.meta.url is realpath'ed away).
const resolvers = [
  createRequire(import.meta.url),
  createRequire(path.join(process.cwd(), 'noop.js')),
];
let payloadDir;
let resolveErr;
try {
  let resolved;
  for (const req of resolvers) {
    try {
      resolved = req.resolve(`${pkgName}/package.json`);
      break;
    } catch (e) {
      resolveErr = e;
    }
  }
  if (!resolved) throw resolveErr ?? new Error('MODULE_NOT_FOUND');
  payloadDir = path.join(path.dirname(resolved), 'payload');
} catch (err) {
  fail(
    `缺少平台包 ${pkgName}(错误: ${err instanceof Error ? (err.code ?? err.message) : String(err)})。
修复方式:
  npm install -g ${cliName}@${CLI_VERSION}
  # 或显式安装平台包: npm install -g ${pkgName}@${CLI_VERSION}
  # 注意: 不要使用 --omit=optional 安装。`,
    1,
  );
}

const manifestPath = path.join(payloadDir, 'manifest.json');
if (!existsSync(manifestPath)) {
  fail(`平台包不完整: 未找到 ${manifestPath}。请重新安装 ${pkgName}。`, 1);
}
let manifest;
try {
  manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
} catch {
  fail(`平台包 manifest.json 损坏。请重新安装 ${pkgName}。`, 1);
}

if (manifest.version !== CLI_VERSION) {
  fail(
    `版本不一致: CLI ${CLI_VERSION} vs 平台包 ${pkgName} ${manifest.version}。请统一重装两个包。`,
    1,
  );
}
if (manifest.platform !== platform || manifest.arch !== arch) {
  fail(`平台包架构不匹配: 期望 ${key},实际 ${manifest.platform}-${manifest.arch}。`, 1);
}

async function verifyArtifact(file, expectedSha) {
  const actual = await sha256File(file);
  if (actual !== expectedSha) {
    fail(
      `完整性校验失败: ${path.basename(file)}\n  期望 SHA-256: ${expectedSha}\n  实际 SHA-256: ${actual}\n请重新安装 ${pkgName};不要绕过校验。`,
      1,
    );
  }
}

// Reject unknown options; `--` permits filenames beginning with a dash.
const separator = args.indexOf('--');
const options = separator < 0 ? args : args.slice(0, separator);
if (options.some((arg) => arg.startsWith('-')))
  fail('未知选项。使用 --help 查看用法；以 - 开头的路径请放在 -- 后。');
const fileArgs = (separator < 0 ? args : [...options, ...args.slice(separator + 1)]).map((file) =>
  path.resolve(file),
);
const expectedArtifact = platform === 'darwin' ? 'Mivark.app.zip' : 'Mivark.exe';
if (manifest.artifact !== expectedArtifact || !/^[a-f0-9]{64}$/.test(manifest.sha256)) {
  fail('平台包 manifest 的 artifact 或 SHA-256 无效，请重新安装。');
}

try {
  if (platform === 'darwin') {
    const appPath = await prepareMacCache({
      zipPath: path.join(payloadDir, expectedArtifact),
      cacheBase: path.join(homedir(), 'Library', 'Application Support', 'Mivark', 'npm'),
      manifest,
    });
    // Wait for LaunchServices acceptance, not for the long-lived GUI to exit.
    // Start a process for path requests even when LaunchServices already has a
    // window. The single-instance plugin forwards the arguments to that window.
    runChecked(
      'open',
      fileArgs.length ? ['-n', '-a', appPath, '--args', ...fileArgs] : ['-a', appPath],
    );
  } else {
    const exePath = path.join(payloadDir, expectedArtifact);
    await verifyArtifact(exePath, manifest.sha256);
    // Success means OS process creation, not GUI readiness/WebView2 availability.
    await launchDetached(exePath, fileArgs);
  }
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
