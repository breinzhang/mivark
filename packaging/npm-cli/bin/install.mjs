import { spawnSync, spawn } from 'node:child_process';
import { lstat, mkdir, mkdtemp, realpath, rename, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { launchDetached, runChecked, sha256File, withCacheLock } from './runtime.mjs';

const stableVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const macApp = (directory, identity) => path.join(directory, identity.productName + '.app');

export function platformError(platform, arch, run = spawnSync) {
  if (platform === 'darwin' && arch === 'x64') {
    const translated = run('/usr/sbin/sysctl', ['-in', 'sysctl.proc_translated'], {
      encoding: 'utf8',
    });
    return translated.stdout?.trim() === '1'
      ? '当前 x64 Node 正在 Rosetta 下运行。请切换到原生 arm64 Node，再重新安装 npm 包。'
      : '新版 Mivark 已停止支持 Intel Mac。请使用最后一个兼容版 v0.1.10：https://github.com/breinzhang/mivark/releases/tag/v0.1.10';
  }
  return '不支持的平台 ' + platform + '-' + arch + '。支持 macOS Apple Silicon 和 Windows x64。';
}

export async function verifiedPayload(payloadDir, manifest, identity, platform, arch, kind) {
  const files = {
    appZip: 'Mivark.app.zip',
    portableExe: 'Mivark.exe',
    setupExe: 'Mivark-setup.exe',
  };
  if (
    manifest.schema !== 2 ||
    manifest.version !== identity.version ||
    manifest.appIdentifier !== identity.appIdentifier ||
    manifest.productName !== identity.productName ||
    manifest.publisher !== identity.publisher ||
    manifest.platform !== platform ||
    manifest.arch !== arch
  ) {
    throw new Error('平台包 manifest 与 CLI 的发行身份、版本或架构不一致，请重新安装。');
  }
  const artifact = manifest.artifacts?.[kind];
  if (!artifact || artifact.file !== files[kind] || !/^[a-f0-9]{64}$/.test(artifact.sha256)) {
    throw new Error('平台包载荷或 SHA-256 无效，请重新安装。');
  }
  const file = path.join(payloadDir, artifact.file);
  if ((await sha256File(file)) !== artifact.sha256)
    throw new Error('平台包完整性校验失败，请重新安装。');
  return { file, sha256: artifact.sha256 };
}

export function readMacApp(app, identity, run = spawnSync) {
  try {
    const plist = (key) =>
      run(
        '/usr/bin/plutil',
        ['-extract', key, 'raw', '-o', '-', path.join(app, 'Contents', 'Info.plist')],
        { encoding: 'utf8' },
      ).stdout?.trim();
    if (plist('CFBundleIdentifier') !== identity.appIdentifier) return null;
    const executable = plist('CFBundleExecutable');
    const version = plist('CFBundleShortVersionString');
    if (
      !/^[\w.-]+$/.test(executable ?? '') ||
      executable === '..' ||
      !stableVersion.test(version ?? '')
    )
      return null;
    const machO = run(
      '/usr/bin/lipo',
      ['-archs', path.join(app, 'Contents', 'MacOS', executable)],
      { encoding: 'utf8' },
    );
    if (machO.status !== 0 || !machO.stdout?.trim().split(/\s+/).includes('arm64')) return null;
    if (run('/usr/bin/codesign', ['--verify', '--deep', '--strict', app]).status !== 0) return null;
    return { path: app, version };
  } catch {
    return null;
  }
}

export function findMacInstall(identity, home = homedir(), read = readMacApp) {
  return (
    read(macApp(path.join(home, 'Applications'), identity), identity) ??
    read(macApp('/Applications', identity), identity)
  );
}

function macRunning(identity) {
  const script = [
    'ObjC.import("AppKit");',
    'function run(argv) {',
    'const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(argv[0]);',
    'const paths = [];',
    'for (let i = 0; i < apps.count; i++) paths.push(ObjC.unwrap(apps.objectAtIndex(i).bundleURL.path));',
    'return JSON.stringify(paths);',
    '}',
  ].join('\n');
  return JSON.parse(
    runChecked('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script, identity.appIdentifier]),
  );
}

const windowsIdentity = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new()
$product = $env:MIVARK_CLI_PRODUCT
$publisher = $env:MIVARK_CLI_PUBLISHER

function Normalize($value) {
  if (!$value) { return $null }
  $value = $value.Trim().Trim('"')
  if ($value.StartsWith('\\?\UNC\', [StringComparison]::OrdinalIgnoreCase)) { $value = '\\' + $value.Substring(8) }
  elseif ($value.StartsWith('\\?\')) { $value = $value.Substring(4) }
  if ($value -notmatch '^(?:[a-zA-Z]:\\|\\\\)') { return $null }
  return [IO.Path]::GetFullPath($value).TrimEnd('\')
}

function MatchesIdentity($exe) {
  try {
    if (![IO.File]::Exists($exe)) { return $false }
    $v = [Diagnostics.FileVersionInfo]::GetVersionInfo($exe)
    return $v.ProductName -eq $product -and $v.CompanyName -eq $publisher
  } catch { return $false }
}

function ReadInstall($hive) {
  $uninstall = $null
  $manufacturer = $null
  try {
    $uninstall = $hive.OpenSubKey("Software\Microsoft\Windows\CurrentVersion\Uninstall\$product")
    $manufacturer = $hive.OpenSubKey("Software\$publisher\$product")
    if (!$uninstall -or !$manufacturer) { return $null }
    if ($uninstall.GetValue('DisplayName') -ne $product -or $uninstall.GetValue('Publisher') -ne $publisher) { return $null }
    $dir = Normalize ($uninstall.GetValue('InstallLocation'))
    $name = $uninstall.GetValue('MainBinaryName')
    $version = $uninstall.GetValue('DisplayVersion')
    if (!$dir -or $dir -ne (Normalize ($manufacturer.GetValue(''))) -or $name -ne 'mivark.exe' -or $version -notmatch '^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$') { return $null }
    $uninstaller = Join-Path $dir 'uninstall.exe'
    if ((Normalize ($uninstall.GetValue('UninstallString'))) -ne $uninstaller -or ![IO.File]::Exists($uninstaller)) { return $null }
    $exe = Join-Path $dir $name
    if (!(MatchesIdentity $exe) -or [Diagnostics.FileVersionInfo]::GetVersionInfo($exe).ProductVersion -ne $version) { return $null }
    return @{ path = $exe; version = $version }
  } finally {
    if ($uninstall) { $uninstall.Close() }
    if ($manufacturer) { $manufacturer.Close() }
  }
}
`;

function windowsQuery(identity, script) {
  const powershell = path.join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const result = spawnSync(
    powershell,
    [
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(windowsIdentity + script, 'utf16le').toString('base64'),
    ],
    {
      encoding: 'utf8',
      timeout: 15_000,
      env: {
        ...process.env,
        MIVARK_CLI_PRODUCT: identity.productName,
        MIVARK_CLI_PUBLISHER: identity.publisher,
      },
    },
  );
  if (result.error || result.status !== 0)
    throw new Error(
      '无法读取 Windows 安装或进程信息：' + (result.error?.message ?? result.stderr.trim()),
    );
  return JSON.parse(result.stdout);
}

export function findWindowsInstall(identity) {
  return windowsQuery(
    identity,
    String.raw`
$install = ReadInstall ([Microsoft.Win32.Registry]::CurrentUser)
if (!$install) {
  $install = ReadInstall ([Microsoft.Win32.Registry]::LocalMachine)
  if ($install) { $install.system = $true }
}
if ($null -eq $install) {
  # Windows PowerShell 5.1 emits no JSON for a null input.
  'null'
} else {
  ConvertTo-Json -InputObject $install -Compress
}
`,
  );
}

function windowsRunning(identity) {
  return windowsQuery(
    identity,
    String.raw`
$matches = @(
  Get-CimInstance -ClassName Win32_Process | ForEach-Object {
    $path = $_.ExecutablePath
    if ($path -and (MatchesIdentity $path)) { $path }
  }
)
ConvertTo-Json -InputObject $matches -Compress
`,
  );
}

async function fileIdentity(file) {
  try {
    const resolved = await realpath(file);
    if (process.platform === 'win32') {
      const info = await stat(resolved, { bigint: true });
      if (info.ino !== 0n) return String(info.dev) + ':' + String(info.ino);
      return resolved.toLowerCase();
    }
    return resolved;
  } catch {
    return file;
  }
}

export async function assertNoConflicts(identity, existing) {
  const running = process.platform === 'darwin' ? macRunning(identity) : windowsRunning(identity);
  await rejectConflicts(identity, existing, running);
}

async function rejectConflicts(identity, existing, running) {
  const allowed = existing && (await fileIdentity(existing));
  for (const candidate of running) {
    if ((await fileIdentity(candidate)) !== allowed) {
      throw new Error(
        '请先退出正在运行的 ' + identity.productName + '（' + candidate + '），然后重试。',
      );
    }
  }
}

export async function openMacApp(app, args) {
  runChecked('/usr/bin/open', args.length ? ['-n', '-a', app, '--args', ...args] : ['-a', app]);
}

export async function installMac(identity, payload, home = homedir()) {
  const directory = path.join(home, 'Applications');
  await mkdir(directory, { recursive: true });
  const destination = macApp(directory, identity);
  return withCacheLock(destination + '.install.lock', async () => {
    const existing = findMacInstall(identity, home);
    if (existing) return existing;
    await assertNoConflicts(identity);
    try {
      await lstat(destination);
      throw new Error(destination + ' 已有同名项目。请先移走它再重试。');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const artifact = await payload('appZip');
    const stage = await mkdtemp(path.join(directory, '.mivark-install-'));
    const hidden = stage + '.noindex';
    try {
      await rename(stage, hidden);
      runChecked('/usr/bin/ditto', ['-x', '-k', artifact.file, hidden]);
      const app = macApp(hidden, identity);
      const verified = readMacApp(app, identity);
      if (verified?.version !== identity.version)
        throw new Error('App 的架构、签名、身份或版本无效，请重新安装 npm 包。');
      await assertNoConflicts(identity);
      if (
        await lstat(destination).catch((error) => {
          if (error.code !== 'ENOENT') throw error;
          return null;
        })
      )
        throw new Error(destination + ' 已有同名项目。请先移走它再重试。');
      await rename(app, destination);
      return { ...verified, path: destination };
    } finally {
      await rm(stage, { recursive: true, force: true });
      await rm(hidden, { recursive: true, force: true });
    }
  });
}

async function withWindowsLaunchLock(identity, base, action) {
  await mkdir(base, { recursive: true });
  return withCacheLock(path.join(base, '.' + identity.appIdentifier + '.npm-install.lock'), action);
}

function runSetup(file) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, [], { stdio: 'ignore' });
    child.once('error', reject);
    child.once('exit', resolve);
  });
}

export async function installWindows(
  identity,
  payload,
  {
    base = process.env.LOCALAPPDATA ?? homedir(),
    find = findWindowsInstall,
    running = windowsRunning,
    setup = runSetup,
  } = {},
) {
  return withWindowsLaunchLock(identity, base, async () => {
    const existing = find(identity);
    if (existing) return existing;
    await rejectConflicts(identity, null, running(identity));
    const artifact = await payload('setupExe');
    await rejectConflicts(identity, null, running(identity));
    const status = await setup(artifact.file);
    const installed = status === 0 ? find(identity) : null;
    if (!installed || installed.system || installed.version !== identity.version) {
      throw new Error('Setup 已取消或未完成安装。请再次执行 mivark install-app。');
    }
    // The final Setup page can start the installed app before Setup exits.
    await rejectConflicts(identity, installed.path, running(identity));
    return installed;
  });
}

export async function launchWindows(
  identity,
  payload,
  args,
  {
    base = process.env.LOCALAPPDATA ?? homedir(),
    find = findWindowsInstall,
    running = windowsRunning,
    open = openWindowsApp,
  } = {},
) {
  return withWindowsLaunchLock(identity, base, async () => {
    const installed = find(identity);
    const file = installed?.path ?? (await payload('portableExe')).file;
    await rejectConflicts(identity, file, running(identity));
    await open(file, args, !installed);
  });
}

async function openWindowsApp(exe, args, portable) {
  const env = { ...process.env };
  delete env.MIVARK_NPM_PORTABLE;
  if (portable) env.MIVARK_NPM_PORTABLE = '1';
  await launchDetached(exe, args, spawn, env);
}
