import assert from 'node:assert/strict';
import process from 'node:process';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { buildUpdaterManifest } from '../../scripts/release-updater-manifest.mjs';

test('skips manifest generation when no updater signatures exist', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mivark-manifest-none-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const manifest = buildUpdaterManifest({
    releaseDir: dir,
    version: '0.1.7',
    repo: 'breinzhang/mivark',
  });
  assert.equal(manifest, null);

  const output = path.join(dir, 'latest.json');
  execFileSync(process.execPath, ['scripts/release-updater-manifest.mjs', dir, output], {
    env: { ...process.env, GITHUB_REPOSITORY: 'breinzhang/mivark' },
  });
  assert.equal(existsSync(output), false);
});

test('generates static Tauri v2 latest.json when all platform artifacts and signatures exist', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mivark-manifest-full-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const version = execFileSync(process.execPath, ['scripts/release-version.mjs'], {
    encoding: 'utf8',
  }).trim();

  const files = [
    [`Mivark-${version}-darwin-arm64.app.tar.gz`, 'arm64-sig'],
    [`Mivark-${version}-darwin-x64.app.tar.gz`, 'x64-sig'],
    [`Mivark-${version}-win32-x64-setup.exe`, 'win-sig'],
  ];
  for (const [artifact, signature] of files) {
    await writeFile(path.join(dir, artifact), 'binary');
    await writeFile(path.join(dir, `${artifact}.sig`), `${signature}\n`);
  }

  const output = path.join(dir, 'out', 'latest.json');
  execFileSync(process.execPath, ['scripts/release-updater-manifest.mjs', dir, output], {
    env: { ...process.env, GITHUB_REPOSITORY: 'breinzhang/mivark' },
  });

  const manifest = JSON.parse(await readFile(output, 'utf8'));
  assert.equal(manifest.version, version);
  assert.equal(manifest.notes, `Mivark v${version}`);
  assert.ok(Date.parse(manifest.pub_date) > 0);
  assert.deepEqual(manifest.platforms['darwin-aarch64'], {
    signature: 'arm64-sig',
    url: `https://github.com/breinzhang/mivark/releases/download/v${version}/Mivark-${version}-darwin-arm64.app.tar.gz`,
  });
  assert.deepEqual(manifest.platforms['darwin-x86_64'], {
    signature: 'x64-sig',
    url: `https://github.com/breinzhang/mivark/releases/download/v${version}/Mivark-${version}-darwin-x64.app.tar.gz`,
  });
  assert.deepEqual(manifest.platforms['windows-x86_64'], {
    signature: 'win-sig',
    url: `https://github.com/breinzhang/mivark/releases/download/v${version}/Mivark-${version}-win32-x64-setup.exe`,
  });
});

test('fails when updater signatures are only partially present', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mivark-manifest-partial-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, 'Mivark-0.1.7-darwin-arm64.app.tar.gz'), 'binary');
  await writeFile(path.join(dir, 'Mivark-0.1.7-darwin-arm64.app.tar.gz.sig'), 'sig');

  assert.throws(
    () =>
      buildUpdaterManifest({
        releaseDir: dir,
        version: '0.1.7',
        repo: 'breinzhang/mivark',
      }),
    /Missing updater artifact|Missing updater signature/,
  );
});
