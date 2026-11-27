import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const platforms = {
  'darwin-arm64': ['darwin', 'arm64', 'zip', 'Mivark.app.zip'],
  'darwin-x64': ['darwin', 'x64', 'zip', 'Mivark.app.zip'],
  'win32-x64': ['win32', 'x64', 'exe', 'Mivark.exe'],
};
const [assetDir, outputDir] = process.argv.slice(2);
const scope = process.env.NPM_SCOPE;
if (!assetDir || !outputDir || !/^@[a-z0-9][a-z0-9_-]*$/.test(scope ?? '')) {
  throw new Error('Usage: NPM_SCOPE=@your-scope node scripts/package-npm.mjs ASSETS OUTPUT');
}
const githubRepo = process.env.GITHUB_REPOSITORY;
const repository =
  githubRepo && /^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/i.test(githubRepo)
    ? { type: 'git', url: `git+https://github.com/${githubRepo}.git` }
    : undefined;

const output = resolve(outputDir);
mkdirSync(output, { recursive: true });
const version = execFileSync(process.execPath, ['scripts/release-version.mjs'], {
  encoding: 'utf8',
}).trim();
const temp = mkdtempSync(join(tmpdir(), 'mivark-npm-'));
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const writeJson = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
const packed = [];

function pack(source, name, overrides, prepare) {
  const directory = join(temp, name);
  mkdirSync(directory);
  const pkg = readJson(join(source, 'package.json'));
  writeJson(join(directory, 'package.json'), {
    ...pkg,
    ...overrides,
    ...(repository ? { repository } : {}),
    name: `${scope}/${name}`,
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
  packed.push({ name: info.name, filename: info.filename, integrity: info.integrity });
}

try {
  const optionalDependencies = {};
  for (const [key, [platform, arch, extension, artifact]] of Object.entries(platforms)) {
    const name = `mivark-${key}`;
    optionalDependencies[`${scope}/${name}`] = version;
    pack(
      `packaging/npm-platforms/${name}`,
      name,
      { description: `Mivark precompiled desktop application (${key})` },
      (directory) => {
        const payload = join(directory, 'payload');
        const source = join(assetDir, `Mivark-${version}-${key}.${extension}`);
        mkdirSync(payload);
        copyFileSync(source, join(payload, artifact));
        const sha256 = createHash('sha256').update(readFileSync(source)).digest('hex');
        writeJson(join(payload, 'manifest.json'), { version, platform, arch, artifact, sha256 });
      },
    );
  }

  pack('packaging/npm-cli', 'mivark', { optionalDependencies }, (directory) => {
    mkdirSync(join(directory, 'bin'));
    for (const file of ['mivark.mjs', 'runtime.mjs']) {
      copyFileSync(join('packaging/npm-cli/bin', file), join(directory, 'bin', file));
    }
    const readmeRepo = repository ? githubRepo : 'breinzhang/mivark';
    const githubUrl = `https://github.com/${readmeRepo}`;
    const readme = readFileSync('README.md', 'utf8')
      .replaceAll('@breinzhang/mivark', `${scope}/mivark`)
      .replaceAll('](../../releases)', `](${githubUrl}/releases)`)
      .replaceAll(
        /(\]\(|href=")(?![a-z][a-z\d+.-]*:|[/#])(?=[^\s)"])/gi,
        `$1${githubUrl}/blob/main/`,
      )
      .replaceAll(
        'src="assets/',
        `src="https://raw.githubusercontent.com/${readmeRepo}/main/assets/`,
      );
    writeFileSync(join(directory, 'README.md'), readme);
  });
  writeJson(join(output, 'packages.json'), { version, packed });
} finally {
  rmSync(temp, { recursive: true, force: true });
}
