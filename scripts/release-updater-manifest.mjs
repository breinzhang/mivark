import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const repositoryPattern = /^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/i;

export function buildUpdaterManifest({
  releaseDir,
  version,
  repo,
  pubDate = new Date().toISOString(),
  notes = `Mivark v${version}`,
}) {
  if (!repositoryPattern.test(repo ?? '')) {
    throw new Error('Set GITHUB_REPOSITORY to OWNER/REPO.');
  }
  if (!version) {
    throw new Error('Version is required.');
  }

  const targets = [
    ['darwin-aarch64', `Mivark-${version}-darwin-arm64.app.tar.gz`],
    ['darwin-x86_64', `Mivark-${version}-darwin-x64.app.tar.gz`],
    ['windows-x86_64', `Mivark-${version}-win32-x64-setup.exe`],
  ];

  const hasSig = targets.map(([, file]) => existsSync(join(releaseDir, `${file}.sig`)));
  if (hasSig.every((present) => !present)) {
    return null;
  }

  const platforms = {};
  for (const [target, file] of targets) {
    const assetPath = join(releaseDir, file);
    const sigPath = `${assetPath}.sig`;
    if (!existsSync(assetPath)) {
      throw new Error(`Missing updater artifact for ${target}: ${file}`);
    }
    if (!existsSync(sigPath)) {
      throw new Error(`Missing updater signature for ${target}: ${file}.sig`);
    }
    const signature = readFileSync(sigPath, 'utf8').trim();
    if (!signature) {
      throw new Error(`Empty updater signature for ${target}: ${file}.sig`);
    }
    platforms[target] = {
      signature,
      url: `https://github.com/${repo}/releases/download/v${version}/${file}`,
    };
  }

  return {
    version,
    notes,
    pub_date: pubDate,
    platforms,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [releaseDir, outputPath] = process.argv.slice(2);
  if (!releaseDir || !outputPath) {
    throw new Error('Usage: node scripts/release-updater-manifest.mjs <releaseDir> <outputPath>');
  }
  const version = execFileSync(process.execPath, ['scripts/release-version.mjs'], {
    encoding: 'utf8',
  }).trim();
  const manifest = buildUpdaterManifest({
    releaseDir,
    version,
    repo: process.env.GITHUB_REPOSITORY,
  });
  if (!manifest) {
    console.log('No updater signatures found; skipping latest.json generation.');
    process.exit(0);
  }
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, JSON.stringify(manifest, null, 2) + '\n');
  console.log(`Generated updater manifest at ${outputPath} for v${version}.`);
}
