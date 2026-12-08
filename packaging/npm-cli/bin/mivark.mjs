#!/usr/bin/env node
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {
  assertNoConflicts,
  findMacInstall,
  installMac,
  installWindows,
  openMacApp,
  launchWindows,
  platformError,
  readMacApp,
  verifiedPayload,
} from './install.mjs';
import { prepareMacCache } from './runtime.mjs';

const metadata = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const { name, version, optionalDependencies, mivarkApp: identity } = metadata;
const args = process.argv.slice(2);
const separator = args.indexOf('--');
const options = separator === -1 ? args : args.slice(0, separator);
const install = options.length === 1 && args.length === 1 && options[0] === 'install-app';
const { platform, arch } = process;
const key = platform + '-' + arch;

async function main() {
  if (options.includes('--help') || options.includes('-h')) {
    console.log(
      [
        'mivark ' + version,
        '  mivark install-app     安装或查找可自更新的桌面应用',
        '  mivark [--] [文件或文件夹路径...]  打开桌面应用',
        '  mivark --version      显示 npm CLI 版本',
      ].join('\n'),
    );
    return;
  }
  if (options.includes('--version') || options.includes('-V')) {
    console.log('mivark ' + version);
    return;
  }
  if (options.some((arg) => arg.startsWith('-'))) {
    throw new Error('未知选项。以 - 开头的文件路径请放在 -- 后。');
  }
  const packageName = Object.keys(optionalDependencies).find((item) =>
    item.endsWith('/mivark-' + key),
  );
  if (!packageName) throw new Error(platformError(platform, arch));
  const appIdentity = { ...identity, version };
  const payload = async (kind) => {
    const resolvers = [
      createRequire(import.meta.url),
      createRequire(path.join(process.cwd(), 'noop.js')),
    ];
    for (const resolve of resolvers) {
      let pkg;
      try {
        pkg = resolve.resolve(packageName + '/package.json');
      } catch (err) {
        if (err.code === 'MODULE_NOT_FOUND') continue;
        throw err;
      }
      const { name: platformName, version: platformVersion } = JSON.parse(
        readFileSync(pkg, 'utf8'),
      );
      if (platformName !== packageName || platformVersion !== version)
        throw new Error('平台包与 CLI 的版本不一致，请统一重装。');
      const directory = path.join(path.dirname(pkg), 'payload');
      const manifest = JSON.parse(readFileSync(path.join(directory, 'manifest.json'), 'utf8'));
      return verifiedPayload(directory, manifest, appIdentity, platform, arch, kind);
    }
    throw new Error(
      '缺少平台包 ' +
        packageName +
        '。请执行 npm install -g ' +
        name +
        '@' +
        version +
        '，并保留可选依赖。',
    );
  };

  if (install) {
    const installed = await (platform === 'darwin'
      ? installMac(appIdentity, payload)
      : installWindows(appIdentity, payload));
    console.log(appIdentity.productName + ' ' + installed.version + ' — ' + installed.path);
    if (installed.system) console.log('检测到系统级安装。请继续使用原安装方式管理更新。');
    else if (compareVersions(installed.version, version) < 0)
      console.log('可在已安装的应用中检查更新。');
    return;
  }

  // A leading -- makes install-app and any leading-dash arguments file paths.
  const files = args.filter((_, index) => index !== separator).map((item) => path.resolve(item));
  if (platform === 'win32') {
    await launchWindows(appIdentity, payload, files);
    return;
  }
  const existing = findMacInstall(appIdentity);
  if (existing) {
    await assertNoConflicts(appIdentity, existing.path);
    await openMacApp(existing.path, files);
  } else {
    const { file, sha256 } = await payload('appZip');
    const app = await prepareMacCache({
      zipPath: file,
      cacheBase: path.join(
        homedir(),
        'Library',
        'Application Support',
        appIdentity.productName,
        'npm',
      ),
      manifest: { version, arch, sha256 },
      appName: appIdentity.productName + '.app',
      validate: (candidate) => {
        if (readMacApp(candidate, appIdentity)?.version !== version)
          throw new Error('应用缓存的发行身份、架构或版本不匹配。');
      },
    });
    await openMacApp(app, files);
  }
}

function compareVersions(a, b) {
  const right = b.split('.').map(Number);
  return (
    a
      .split('.')
      .map((part, i) => Number(part) - right[i])
      .find(Boolean) ?? 0
  );
}

try {
  await main();
} catch (error) {
  console.error('mivark: ' + (error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
}
