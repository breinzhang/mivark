import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { buildIdentity, verifyBuildIdentity } from './release-config.mjs';
import { verifyAsset } from './release-signature.mjs';
import {
  readJson,
  releaseFilename,
  releaseTargets,
  validateReleaseAssets,
} from './release-targets.mjs';
import { buildUpdaterManifest } from './release-updater-manifest.mjs';

const [mode, directory, output] = process.argv.slice(2);
const env = process.env;
const identity = buildIdentity();
const { VERSION: version, RELEASE_PROFILE: profile, TAURI_UPDATER_PUBKEY: key } = env;
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const writeJson = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n');

function hashFiles(root, subdir = '') {
  const files = {};
  for (const name of readdirSync(join(root, subdir)).sort()) {
    if (!/^[\w.-]+$/.test(name)) throw new Error('Unexpected distribution path: ' + name);
    const relative = subdir ? subdir + '/' + name : name;
    if (relative === 'distribution.json') continue;
    const path = join(root, relative);
    const stat = lstatSync(path);
    if (stat.isDirectory()) Object.assign(files, hashFiles(root, relative));
    else if (stat.isFile()) files[relative] = hash(readFileSync(path));
    else throw new Error('Unexpected entry: ' + relative);
  }
  return files;
}

function verifySignedAssets(root, releaseVersion) {
  for (const [platform, target] of Object.entries(releaseTargets)) {
    const file = releaseFilename(releaseVersion, platform, target.updaterExtension);
    verifyAsset(join(root, file), key, releaseVersion, file);
  }
}

if (mode === 'assemble') {
  validateReleaseAssets(directory, version);
  const builds = Object.entries(releaseTargets).map(([platform, { target }]) => {
    const file = join(directory, platform + '.build.json');
    const record = readJson(file);
    verifyBuildIdentity(record, identity, key, profile);
    if (
      record.target !== target ||
      record.version !== version ||
      record.sourceSha !== env.GITHUB_SHA
    ) {
      throw new Error('Build version, source commit or target differs from the release plan.');
    }
    return [file, record];
  });
  verifySignedAssets(directory, version);
  for (const [file] of builds) unlinkSync(file);
  const pubDate = new Date(
    execFileSync('git', ['show', '-s', '--format=%cI', env.GITHUB_SHA], {
      encoding: 'utf8',
    }).trim(),
  ).toISOString();
  const notes =
    'Mivark v' +
    version +
    '\n\n' +
    'npm users can run mivark install-app to use in-app updates. Releases support macOS Apple Silicon and Windows x64. ' +
    'The last Intel Mac release is [v0.1.10](https://github.com/breinzhang/mivark/releases/tag/v0.1.10).';
  writeJson(
    join(directory, 'latest.json'),
    buildUpdaterManifest({ releaseDir: directory, version, repo: identity.repo, pubDate, notes }),
  );
  mkdirSync(output);
  execFileSync(process.execPath, ['scripts/package-npm.mjs', directory, join(output, 'npm')], {
    stdio: 'inherit',
  });
  execFileSync(
    process.execPath,
    ['scripts/release-cask.mjs', directory, join(output, 'mivark.rb')],
    {
      env: { ...env, GITHUB_REPOSITORY: identity.repo },
      stdio: 'inherit',
    },
  );
  writeFileSync(
    join(directory, 'SHA256SUMS.txt'),
    Object.entries(hashFiles(directory))
      .map(([name, sha]) => sha + '  ' + name + '\n')
      .join(''),
  );
  renameSync(directory, join(output, 'github'));
  writeFileSync(join(output, 'release-notes.md'), notes + '\n');
  writeJson(join(output, 'distribution.json'), {
    schema: 1,
    version,
    sourceSha: env.GITHUB_SHA,
    runId: env.GITHUB_RUN_ID,
    runAttempt: env.GITHUB_RUN_ATTEMPT,
    profile,
    identity,
    keyHash: builds[0][1].keyHash,
    files: hashFiles(output),
  });
} else if (mode === 'verify') {
  const recordPath = join(directory, 'distribution.json');
  const record = readJson(recordPath);
  verifyBuildIdentity(record, identity, key, profile);
  if (
    record.schema !== 1 ||
    record.sourceSha !== env.SOURCE_SHA ||
    record.runId !== env.SOURCE_RUN_ID ||
    !/^\d+\.\d+\.\d+$/.test(record.version) ||
    (version && record.version !== version) ||
    JSON.stringify(hashFiles(directory)) !== JSON.stringify(record.files)
  ) {
    throw new Error('Frozen distribution metadata or file hashes do not match.');
  }
  verifySignedAssets(join(directory, 'github'), record.version);
  const manifestHash = hash(readFileSync(recordPath));
  if (env.MANIFEST_HASH && manifestHash !== env.MANIFEST_HASH)
    throw new Error('Frozen distribution manifest hash does not match.');
  if (output)
    writeFileSync(
      output,
      'VERSION=' +
        record.version +
        '\nSOURCE_SHA=' +
        record.sourceSha +
        '\nMANIFEST_HASH=' +
        manifestHash +
        '\n',
    );
  console.log(manifestHash);
} else {
  throw new Error(
    'Usage: node scripts/release-distribution.mjs assemble ASSETS OUTPUT | verify DISTRIBUTION [ENV_FILE]',
  );
}
