import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const releaseTargets = {
  'darwin-arm64': {
    os: 'macos-latest',
    target: 'aarch64-apple-darwin',
    platform: 'darwin',
    arch: 'arm64',
    manifestKey: 'darwin-aarch64',
    extensions: ['.dmg', '.zip'],
    updaterExtension: '.app.tar.gz',
    payloads: { appZip: ['.zip', 'Mivark.app.zip'] },
  },
  'win32-x64': {
    os: 'windows-latest',
    target: 'x86_64-pc-windows-msvc',
    platform: 'win32',
    arch: 'x64',
    manifestKey: 'windows-x86_64',
    extensions: ['.exe', '-setup.exe'],
    updaterExtension: '-setup.exe',
    payloads: { portableExe: ['.exe', 'Mivark.exe'], setupExe: ['-setup.exe', 'Mivark-setup.exe'] },
  },
};

export function releaseFilename(version, key, extension) {
  return `Mivark-${version}-${key}${extension}`;
}

export function buildMatrix() {
  return {
    include: Object.entries(releaseTargets).map(([platform, { os, target }]) => ({
      os,
      target,
      platform,
    })),
  };
}

export function validateBuildTarget(platform, target) {
  if (!releaseTargets[platform] || releaseTargets[platform].target !== target) {
    throw new Error(`Unexpected release platform and Rust target: ${platform}, ${target}`);
  }
}

export function validateReleaseAssets(directory, version) {
  const expected = new Set();
  for (const [key, { extensions, updaterExtension }] of Object.entries(releaseTargets)) {
    for (const extension of [...extensions, updaterExtension, `${updaterExtension}.sig`]) {
      expected.add(releaseFilename(version, key, extension));
    }
    expected.add(`${key}.build.json`);
  }
  const names = readdirSync(directory);
  if (names.length !== expected.size || names.some((name) => !expected.has(name))) {
    throw new Error(
      `Unexpected release inputs. Expected ${[...expected].sort().join(', ')}; got ${names.sort().join(', ')}.`,
    );
  }
  for (const name of names) {
    const stat = statSync(join(directory, name));
    if (!stat.isFile() || !stat.size) throw new Error(`Invalid release file ${name}`);
  }
}

export function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}
