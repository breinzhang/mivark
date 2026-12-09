import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildIdentity } from './release-config.mjs';
import { readJson, releaseFilename, releaseTargets } from './release-targets.mjs';

const [assetDir, outputDir] = process.argv.slice(2);
const { scope, appIdentifier, productName, publisher, repo } = buildIdentity();
const version = process.env.VERSION;
if (
  !assetDir ||
  !outputDir ||
  !/^@[a-z0-9][a-z0-9_-]*$/.test(scope ?? '') ||
  !appIdentifier ||
  !productName ||
  !publisher ||
  !repo ||
  !/^\d+\.\d+\.\d+$/.test(version ?? '')
) {
  throw new Error('Supply the effective release plan and asset/output directories.');
}

const source = resolve(assetDir);
const output = resolve(outputDir);
mkdirSync(output, { recursive: true });
const latest = readJson(join(source, 'latest.json'));
const temp = mkdtempSync(join(tmpdir(), 'mivark-npm-'));
const appIdentity = { appIdentifier, productName, publisher };
const writeJson = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
const packed = [];
const docs = ['LICENSE', 'THIRD_PARTY_NOTICES.txt'];
const limit = 256 * 1024 * 1024;

function pack(name, metadata, files, prepare) {
  const directory = join(temp, name);
  mkdirSync(directory);
  writeJson(join(directory, 'package.json'), {
    ...metadata,
    repository: { type: 'git', url: 'git+https://github.com/' + repo + '.git' },
    name: scope + '/' + name,
    version,
  });
  copyFileSync('LICENSE', join(directory, 'LICENSE'));
  copyFileSync('public/THIRD_PARTY_NOTICES.txt', join(directory, 'THIRD_PARTY_NOTICES.txt'));
  prepare(directory);
  const [info] = JSON.parse(
    execFileSync('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', output], {
      cwd: directory,
      encoding: 'utf8',
    }),
  );
  const expected = ['package.json', ...docs, ...files].sort();
  const actual = info.files.map(({ path }) => path).sort();
  const bytes = readFileSync(join(output, info.filename));
  const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
  if (
    JSON.stringify(expected) !== JSON.stringify(actual) ||
    info.size !== bytes.length ||
    info.unpackedSize !== info.files.reduce((size, file) => size + file.size, 0) ||
    info.integrity !== integrity ||
    (name.startsWith('mivark-updater-') &&
      (info.size > limit || info.unpackedSize > limit - 64 * 1024))
  ) {
    throw new Error('Unexpected npm pack output for ' + name);
  }
  packed.push({
    name: info.name,
    filename: info.filename,
    integrity,
    size: info.size,
    files: actual,
  });
}

try {
  for (const [key, target] of Object.entries(releaseTargets)) {
    const file = releaseFilename(version, key, target.updaterExtension);
    const { signature } = latest.platforms[target.manifestKey];
    pack(
      'mivark-updater-' + key,
      {
        description: 'Mivark verified in-app update (' + key + ')',
        license: 'Apache-2.0',
        files: [file, ...docs],
        mivarkUpdater: {
          schema: 1,
          target: target.manifestKey,
          file,
          signedFilename: file,
          signature,
          pubDate: latest.pub_date,
          notes: latest.notes,
        },
      },
      [file],
      (directory) => copyFileSync(join(source, file), join(directory, file)),
    );
  }

  const optionalDependencies = {};
  for (const [key, { platform, arch, payloads }] of Object.entries(releaseTargets)) {
    const name = 'mivark-' + key;
    const template = join('packaging/npm-platforms', name);
    optionalDependencies[scope + '/' + name] = version;
    pack(
      name,
      {
        ...readJson(join(template, 'package.json')),
        description: 'Mivark install payload (' + key + ')',
      },
      [
        'README.md',
        'payload/manifest.json',
        ...Object.values(payloads).map(([, name]) => 'payload/' + name),
      ],
      (directory) => {
        const payload = join(directory, 'payload');
        mkdirSync(payload);
        copyFileSync(join(template, 'README.md'), join(directory, 'README.md'));
        const artifacts = {};
        for (const [kind, [extension, file]] of Object.entries(payloads)) {
          const asset = join(source, releaseFilename(version, key, extension));
          copyFileSync(asset, join(payload, file));
          artifacts[kind] = {
            file,
            sha256: createHash('sha256').update(readFileSync(asset)).digest('hex'),
          };
        }
        writeJson(join(payload, 'manifest.json'), {
          schema: 2,
          ...appIdentity,
          version,
          platform,
          arch,
          artifacts,
        });
      },
    );
  }

  const cli = 'packaging/npm-cli';
  const bins = readdirSync(join(cli, 'bin')).sort();
  pack(
    'mivark',
    { ...readJson(join(cli, 'package.json')), optionalDependencies, mivarkApp: appIdentity },
    ['README.md', ...bins.map((file) => 'bin/' + file)],
    (directory) => {
      mkdirSync(join(directory, 'bin'));
      for (const file of bins) copyFileSync(join(cli, 'bin', file), join(directory, 'bin', file));
      writeFileSync(
        join(directory, 'README.md'),
        '# Mivark\n\nRun mivark install-app to install Mivark and enable in-app updates.\n',
      );
    },
  );
  writeJson(join(output, 'packages.json'), { version, packed });
} finally {
  rmSync(temp, { recursive: true, force: true });
}
