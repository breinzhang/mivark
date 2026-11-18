#!/usr/bin/env node
// Assemble npm platform packages from native Tauri build artifacts.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';

const root = resolve(new URL('..', import.meta.url).pathname);
const platformsDir = join(root, 'packaging', 'npm-platforms');
const artifactsDir = join(root, 'artifacts', 'release');
const notices = join(root, 'public', 'THIRD_PARTY_NOTICES.txt');
const version = '0.1.0';

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

const PLATFORMS = [
  {
    dir: 'mivark-darwin-arm64',
    platform: 'darwin',
    arch: 'arm64',
    appPath: join(
      root,
      'src-tauri',
      'target',
      'aarch64-apple-darwin',
      'release',
      'bundle',
      'macos',
      'Mivark.app',
    ),
    fallbackAppPath: join(root, 'src-tauri', 'target', 'release', 'bundle', 'macos', 'Mivark.app'),
    artifact: 'Mivark.app.zip',
  },
  {
    dir: 'mivark-darwin-x64',
    platform: 'darwin',
    arch: 'x64',
    appPath: join(
      root,
      'src-tauri',
      'target',
      'x86_64-apple-darwin',
      'release',
      'bundle',
      'macos',
      'Mivark.app',
    ),
    fallbackAppPath: null,
    artifact: 'Mivark.app.zip',
  },
  {
    dir: 'mivark-win32-x64',
    platform: 'win32',
    arch: 'x64',
    appPath: join(root, 'src-tauri', 'target', 'x86_64-pc-windows-msvc', 'release', 'mivark.exe'),
    fallbackAppPath: null,
    artifact: 'Mivark.exe',
    optionalOnMac: true,
  },
];

mkdirSync(artifactsDir, { recursive: true });
function copyLicenseFiles(directory) {
  copyFileSync(join(root, 'LICENSE'), join(directory, 'LICENSE'));
  copyFileSync(notices, join(directory, 'THIRD_PARTY_NOTICES.txt'));
}

const sums = [];
const report = [];

for (const p of PLATFORMS) {
  const pkgDir = join(platformsDir, p.dir);
  const payloadDir = join(pkgDir, 'payload');
  rmSync(payloadDir, { recursive: true, force: true });
  mkdirSync(payloadDir, { recursive: true });

  const appPath = existsSync(p.appPath) ? p.appPath : p.fallbackAppPath;
  if (!appPath || !existsSync(appPath)) {
    const msg = `${p.dir}: build artifact missing (${p.appPath}) — payload NOT assembled`;
    console.warn(`WARN: ${msg}`);
    report.push(`${p.dir}: MISSING (${msg})`);
    continue;
  }
  if (p.optionalOnMac && process.platform !== 'win32') {
    report.push(
      `${p.dir}: SKIPPED on this host (windows payload is assembled on a Windows runner)`,
    );
    continue;
  }

  if (p.platform === 'darwin') {
    const zipPath = join(payloadDir, p.artifact);
    const ditto = spawnSync('ditto', ['-c', '-k', '--keepParent', appPath, zipPath], {
      stdio: 'inherit',
    });
    if (ditto.status !== 0) {
      console.error(`ditto failed for ${p.dir}`);
      process.exitCode = 1;
      continue;
    }
    const digest = sha256(zipPath);
    writeFileSync(
      join(payloadDir, 'manifest.json'),
      JSON.stringify(
        { version, platform: p.platform, arch: p.arch, artifact: p.artifact, sha256: digest },
        null,
        2,
      ) + '\n',
    );
    sums.push(`${digest}  ${p.dir}/${p.artifact}`);
    report.push(`${p.dir}: assembled ${p.artifact} sha256=${digest}`);
  } else {
    const exePath = join(payloadDir, p.artifact);
    copyFileSync(appPath, exePath);
    const digest = sha256(exePath);
    writeFileSync(
      join(payloadDir, 'manifest.json'),
      JSON.stringify(
        { version, platform: p.platform, arch: p.arch, artifact: p.artifact, sha256: digest },
        null,
        2,
      ) + '\n',
    );
    sums.push(`${digest}  ${p.dir}/${p.artifact}`);
    report.push(`${p.dir}: assembled ${p.artifact} sha256=${digest}`);
  }

  copyLicenseFiles(pkgDir);
  const pack = spawnSync('npm', ['pack', '--dry-run'], { cwd: pkgDir, stdio: 'inherit' });
  if (pack.status !== 0) {
    console.error(`npm pack --dry-run failed for ${p.dir}`);
    process.exitCode = 1;
  }
}

const cliDir = join(root, 'packaging', 'npm-cli');
copyLicenseFiles(cliDir);
const cliPack = spawnSync('npm', ['pack', '--dry-run'], {
  cwd: cliDir,
  stdio: 'inherit',
});
if (cliPack.status !== 0) {
  console.error('npm pack --dry-run failed for npm-cli');
  process.exitCode = 1;
}

writeFileSync(join(artifactsDir, 'SHA256SUMS.txt'), sums.join('\n') + (sums.length ? '\n' : ''));
writeFileSync(join(artifactsDir, 'npm-assembly-report.txt'), report.join('\n') + '\n');
console.log('--- assembly report ---');
console.log(report.join('\n'));
