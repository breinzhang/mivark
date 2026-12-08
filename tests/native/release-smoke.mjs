import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import console from 'node:console';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { URL } from 'node:url';

import { releaseFilename, releaseTargets } from '../../scripts/release-targets.mjs';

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
  const github = path.join(root, 'github');
  const npm = path.join(root, 'npm');
  const sums = readFileSync(path.join(github, 'SHA256SUMS.txt'), 'utf8')
    .trimEnd()
    .split(/\r?\n/)
    .map((entry) => {
      const match = /^([a-f0-9]{64}) [ *]([^/\\]+)$/.exec(entry);
      assert(match, 'Invalid checksum entry: ' + entry);
      return [match[2], match[1]];
    });
  const byName = new Map(sums);
  assert.equal(byName.size, sums.length, 'Duplicate release checksum');
  const names = new Set(['latest.json']);
  const updaterManifest = JSON.parse(readFileSync(path.join(github, 'latest.json'), 'utf8'));
  assert.equal(updaterManifest.version, version);
  assert.deepEqual(
    Object.keys(updaterManifest.platforms).sort(),
    Object.values(releaseTargets)
      .map((item) => item.manifestKey)
      .sort(),
  );
  for (const [key, { extensions, updaterExtension }] of Object.entries(releaseTargets)) {
    for (const extension of [...extensions, updaterExtension, updaterExtension + '.sig']) {
      names.add(releaseFilename(version, key, extension));
    }
  }
  assert.deepEqual([...byName.keys()].sort(), [...names].sort());
  assert.deepEqual(readdirSync(github).sort(), [...names, 'SHA256SUMS.txt'].sort());
  for (const [file, sha256] of sums) {
    assert.equal(digest(readFileSync(path.join(github, file))), sha256, file);
  }

  const readTarFile = (tarball, file) =>
    execFileSync('tar', ['-xOf', path.join(npm, tarball), 'package/' + file], {
      maxBuffer: 256 * 1024 * 1024,
    });
  const manifest = JSON.parse(readFileSync(path.join(npm, 'packages.json'), 'utf8'));
  assert.equal(manifest.version, version);
  const keys = Object.keys(releaseTargets);
  const installNames = keys.map((key) => scope + '/mivark-' + key);
  const updaterNames = keys.map((key) => scope + '/mivark-updater-' + key);
  assert.deepEqual(
    manifest.packed.map(({ name }) => name),
    [...updaterNames, ...installNames, scope + '/mivark'],
  );
  const tarballs = new Map();
  for (const { name, filename, integrity, size, files } of manifest.packed) {
    assert.equal(filename, name.slice(1).replace('/', '-') + '-' + version + '.tgz');
    const bytes = readFileSync(path.join(npm, filename));
    assert.equal(size, bytes.length, filename);
    assert.equal(integrity, 'sha512-' + digest(bytes, 'sha512', 'base64'), filename);
    const entries = execFileSync('tar', ['-tzf', path.join(npm, filename)], { encoding: 'utf8' });
    assert.deepEqual(
      entries.trim().split(/\r?\n/).sort(),
      files.map((file) => 'package/' + file).sort(),
    );
    const metadata = JSON.parse(readTarFile(filename, 'package.json'));
    assert.equal(metadata.name, name);
    assert.equal(metadata.version, version);
    tarballs.set(name, { filename, metadata, files });
  }
  assert.deepEqual(
    readdirSync(npm).sort(),
    ['packages.json', ...[...tarballs.values()].map((item) => item.filename)].sort(),
  );
  const launcher = tarballs.get(scope + '/mivark').metadata;
  assert.equal(launcher.bin.mivark, 'bin/mivark.mjs');
  assert.deepEqual(
    launcher.optionalDependencies,
    Object.fromEntries(installNames.map((name) => [name, version])),
  );
  assert(
    launcher.mivarkApp.appIdentifier &&
      launcher.mivarkApp.productName &&
      launcher.mivarkApp.publisher,
  );

  for (const [key, { platform, arch, payloads, updaterExtension, manifestKey }] of Object.entries(
    releaseTargets,
  )) {
    const { filename, metadata } = tarballs.get(scope + '/mivark-' + key);
    assert.deepEqual(metadata.os, [platform]);
    assert.deepEqual(metadata.cpu, [arch]);
    const artifacts = {};
    for (const [kind, [extension, file]] of Object.entries(payloads)) {
      const sha256 = byName.get(releaseFilename(version, key, extension));
      artifacts[kind] = { file, sha256 };
      assert.equal(digest(readTarFile(filename, 'payload/' + file)), sha256);
    }
    assert.deepEqual(JSON.parse(readTarFile(filename, 'payload/manifest.json')), {
      schema: 2,
      ...launcher.mivarkApp,
      version,
      platform,
      arch,
      artifacts,
    });
    const updater = tarballs.get(scope + '/mivark-updater-' + key);
    const file = releaseFilename(version, key, updaterExtension);
    const signature = readFileSync(path.join(github, file + '.sig'), 'utf8').trim();
    assert.equal(updaterManifest.platforms[manifestKey].signature, signature);
    assert(
      new URL(updaterManifest.platforms[manifestKey].url).pathname.endsWith(
        '/v' + version + '/' + file,
      ),
    );
    assert.deepEqual(updater.metadata.mivarkUpdater, {
      schema: 1,
      target: manifestKey,
      file,
      signedFilename: file,
      signature,
      pubDate: updaterManifest.pub_date,
      notes: updaterManifest.notes,
    });
    assert.deepEqual(
      updater.files,
      ['LICENSE', file, 'THIRD_PARTY_NOTICES.txt', 'package.json'].sort(),
    );
    assert.equal(digest(readTarFile(updater.filename, file)), byName.get(file));
    console.log(key + ': release assets, npm install payloads and signed update match');
  }

  const cask = readFileSync(path.join(root, 'mivark.rb'), 'utf8');
  assert(cask.includes('version "' + version + '"'), 'Cask version mismatch');
  assert(
    cask.includes('sha256 "' + byName.get(releaseFilename(version, 'darwin-arm64', '.zip')) + '"'),
    'Cask checksum mismatch',
  );
  assert(cask.includes('v#{version}/Mivark-#{version}-darwin-arm64.zip"'), 'Cask URL mismatch');
  assert.match(cask, /auto_updates true/);
  assert.match(cask, /depends_on arch: :arm64/);
  assert(!/on_intel|darwin-x64/.test(cask), 'Unexpected Intel Mac Cask entry');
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
