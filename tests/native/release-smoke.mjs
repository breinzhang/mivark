import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import console from 'node:console';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { URL } from 'node:url';

const platforms = {
  'darwin-arm64': { artifact: 'Mivark.app.zip', extensions: ['dmg', 'zip'] },
  'darwin-x64': { artifact: 'Mivark.app.zip', extensions: ['dmg', 'zip'] },
  'win32-x64': { artifact: 'Mivark.exe', extensions: ['exe', 'setup.exe'] },
};
const [action, directory, ...args] = process.argv.slice(2);

function digest(data, algorithm = 'sha256', encoding = 'hex') {
  return createHash(algorithm).update(data).digest(encoding);
}

function fixturePdf(text) {
  const stream = text
    ? 'BT /F1 24 Tf 28 86 Td (Mivark offline PDF) Tj ET\n'
    : '0.1 0.5 0.3 rg 28 40 260 60 re f\n';
  const resources = text
    ? '/Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >>'
    : '';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 320 140] /Resources << ${resources} >> /Contents 4 0 R >>`,
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = Buffer.byteLength(pdf);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  return (
    pdf + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  );
}

function createFixtures(root) {
  mkdirSync(root, { recursive: true });
  const project = path.join(root, '文書 日本語');
  mkdirSync(project);
  const png = readFileSync(new URL('../../src-tauri/icons/32x32.png', import.meta.url));
  const files = {
    '入口.md': '# CLI Unicode file\n',
    '関連.markdown': '# Open with association\n',
    '選択.json': '{"selected":true}\n',
    '拖放.md': '# Native file drop\n',
    '冲突.md': '\uFEFF# Original from disk\r\n',
    '離線.md':
      '# Offline resources\n\n![Local green image](./図.png)\n\n![Local SVG](./図.svg)\n\n![Remote blocked](https://example.invalid/image.png)\n',
    'controls.md':
      '# Relative image controls\n\n![ASCII path](./local.png)\n\n![Percent encoded path](./%E5%9B%B3.png)\n',
    'local.png': png,
    '図.png': png,
    '図.svg':
      '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="100"><rect width="240" height="100" fill="#198754"/><text x="16" y="59" fill="#fff" font-size="24">Mivark offline SVG</text><script>document.documentElement.remove()</script></svg>',
    '資料.pdf': fixturePdf(true),
    '図形.pdf': fixturePdf(false),
  };
  for (const [name, bytes] of Object.entries(files)) {
    writeFileSync(path.join(project, name), bytes, { flag: 'wx' });
  }
  console.log(project);
}

function verifyDistribution(root, version, scope) {
  const required = Object.keys(platforms);
  const github = path.join(root, 'github');
  const npm = path.join(root, 'npm');
  const sums = readFileSync(path.join(github, 'SHA256SUMS.txt'), 'utf8')
    .trimEnd()
    .split(/\r?\n/)
    .map((entry) => {
      const match = /^([a-f0-9]{64}) [ *]([^/\\]+)$/.exec(entry);
      assert(match, `Invalid checksum entry: ${entry}`);
      return [match[2], match[1]];
    });
  const sumsByName = new Map(sums);
  assert.equal(sumsByName.size, sums.length, 'Duplicate release checksum');
  assert.deepEqual(
    [...sumsByName.keys()].sort(),
    readdirSync(github)
      .filter((file) => file !== 'SHA256SUMS.txt')
      .sort(),
  );
  for (const [file, sha256] of sums) {
    assert.equal(digest(readFileSync(path.join(github, file))), sha256, file);
  }

  const readTarFile = (tarball, file) =>
    execFileSync('tar', ['-xOf', path.join(npm, tarball), `package/${file}`], {
      maxBuffer: 256 * 1024 * 1024,
    });
  const manifest = JSON.parse(readFileSync(path.join(npm, 'packages.json'), 'utf8'));
  assert.equal(manifest.version, version);
  assert.deepEqual(
    manifest.packed.map(({ name }) => name).sort(),
    [`${scope}/mivark`, ...required.map((key) => `${scope}/mivark-${key}`)].sort(),
  );
  const tarballs = new Map();
  for (const { name, filename, integrity } of manifest.packed) {
    assert.equal(filename, `${name.slice(1).replace('/', '-')}-${version}.tgz`);
    const hash = digest(readFileSync(path.join(npm, filename)), 'sha512', 'base64');
    assert.equal(integrity, `sha512-${hash}`, filename);
    const metadata = JSON.parse(readTarFile(filename, 'package.json'));
    assert.equal(metadata.name, name);
    assert.equal(metadata.version, version);
    tarballs.set(name, { filename, metadata });
  }
  const launcher = tarballs.get(`${scope}/mivark`).metadata;
  assert.equal(launcher.bin.mivark, 'bin/mivark.mjs');
  assert.deepEqual(
    launcher.optionalDependencies,
    Object.fromEntries(Object.keys(platforms).map((key) => [`${scope}/mivark-${key}`, version])),
  );

  const cask = readFileSync(path.join(root, 'mivark.rb'), 'utf8');
  for (const key of required) {
    const { artifact, extensions } = platforms[key];
    const [platform, arch] = key.split('-');
    const prefix = `Mivark-${version}-${key}`;
    for (const extension of extensions) {
      const file = extension === 'setup.exe' ? `${prefix}-${extension}` : `${prefix}.${extension}`;
      assert(sumsByName.has(file), `Missing ${file}`);
    }
    const { filename, metadata } = tarballs.get(`${scope}/mivark-${key}`);
    assert.deepEqual(metadata.os, [platform]);
    assert.deepEqual(metadata.cpu, [arch]);
    const payload = JSON.parse(readTarFile(filename, 'payload/manifest.json'));
    const isMac = platform === 'darwin';
    const releasePayload = sumsByName.get(`${prefix}.${isMac ? 'zip' : 'exe'}`);
    assert.deepEqual(payload, { version, platform, arch, artifact, sha256: releasePayload });
    assert.equal(digest(readTarFile(filename, `payload/${artifact}`)), releasePayload);
    if (isMac) {
      const block = cask.match(
        new RegExp(`on_${arch === 'arm64' ? 'arm' : 'intel'} do([\\s\\S]*?)^  end`, 'm'),
      )?.[1];
      assert(cask.includes(`version "${version}"`), 'Cask version mismatch');
      assert(block?.includes(`sha256 "${releasePayload}"`), `Cask checksum mismatch: ${key}`);
      assert(
        block.includes(`v#{version}/Mivark-#{version}-${key}.zip"`),
        `Cask URL mismatch: ${key}`,
      );
    }
    console.log(`${key}: release checksums, npm payload${isMac ? ', and cask mapping' : ''} match`);
  }
}

function verifyWindowsPayload(installed, portable) {
  const installedBytes = readFileSync(installed);
  const portableBytes = readFileSync(portable);
  if (!installedBytes.equals(portableBytes)) {
    // Tauri builds NSIS with an installer marker and restores the portable marker afterward.
    const from = Buffer.from('__TAURI_BUNDLE_TYPE_VAR_UNK');
    const to = Buffer.from('__TAURI_BUNDLE_TYPE_VAR_NSS');
    const offset = portableBytes.indexOf(from);
    assert(offset >= 0, 'Portable bundle marker missing');
    assert.equal(portableBytes.lastIndexOf(from), offset, 'Ambiguous portable bundle marker');
    to.copy(portableBytes, offset);
    assert(portableBytes.equals(installedBytes), 'Windows payload differs beyond bundle marker');
    console.log('Windows payload matches after normalizing the Tauri NSIS bundle marker');
  } else {
    console.log('Windows payload matches byte-for-byte');
  }
}

if (action === 'fixture' && directory && !args.length) {
  createFixtures(path.resolve(directory));
} else if (action === 'verify' && directory && args.length === 2) {
  const [version, scope] = args;
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.match(scope, /^@[a-z0-9][a-z0-9_-]*$/);
  verifyDistribution(path.resolve(directory), version, scope);
} else if (action === 'windows-payload' && directory && args.length === 1) {
  verifyWindowsPayload(directory, args[0]);
} else {
  throw new Error(
    'Usage: node tests/native/release-smoke.mjs fixture ROOT | verify DISTRIBUTION VERSION NPM_SCOPE | windows-payload INSTALLED_EXE PORTABLE_EXE',
  );
}
