import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const directory = resolve(process.argv[2]);
const { packed, version } = JSON.parse(readFileSync(resolve(directory, 'packages.json'), 'utf8'));
const registry = 'https://registry.npmjs.org/';
const config = mkdtempSync(join(tmpdir(), 'mivark-publish-'));
const options = [
  '--registry',
  registry,
  '--userconfig',
  join(config, 'user.npmrc'),
  '--globalconfig',
  join(config, 'global.npmrc'),
];

function npm(args, stdio = 'pipe') {
  const result = spawnSync('npm', [...options, ...args], { cwd: config, encoding: 'utf8', stdio });
  if (result.error) throw result.error;
  return result;
}

function viewString(spec, field) {
  const result = npm(['view', spec, field, '--json', '--prefer-online']);
  const output = result.stdout.trim();
  if (result.status === 0) {
    const data = output ? JSON.parse(output) : undefined;
    const value = Array.isArray(data) && data.length <= 1 ? data[0] : data;
    if (value === undefined || typeof value === 'string') return value;
    throw new Error('Unexpected npm metadata for ' + spec + ' ' + field);
  }
  if (JSON.parse(output || '{}').error?.code === 'E404') return undefined;
  throw new Error('npm view failed for ' + spec + ': ' + result.stderr.trim());
}

function assertTagCanAdvance(name, version, latest) {
  if (!latest) return;
  const parts = latest
    .match(/^(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.+-]+)?$/)
    ?.slice(1)
    .map(Number);
  const expected = version.split('.').map(Number);
  if (!parts || (parts.map((part, index) => part - expected[index]).find(Boolean) ?? 0) > 0) {
    throw new Error('Refusing to advance ' + name + ' from ' + latest + ' to ' + version);
  }
}

try {
  const exact = (name) => name + '@' + version;
  const latestTag = (name) => viewString(name, 'dist-tags.latest');
  if (process.env.NODE_AUTH_TOKEN) {
    writeFileSync(
      join(config, 'user.npmrc'),
      '//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}\n',
      { mode: 0o600 },
    );
  }
  for (const { name, filename, integrity, size } of packed) {
    const data = readFileSync(join(directory, filename));
    if (
      data.length !== size ||
      integrity !== 'sha512-' + createHash('sha512').update(data).digest('base64')
    ) {
      throw new Error('Frozen npm content mismatch for ' + filename);
    }
    assertTagCanAdvance(name, version, latestTag(name));
    const current = viewString(exact(name), 'dist.integrity');
    if (current !== undefined && current !== integrity)
      throw new Error(exact(name) + ' already has different contents.');
  }

  for (const { name, filename, integrity } of packed) {
    const latest = latestTag(name);
    assertTagCanAdvance(name, version, latest);
    const remote = viewString(exact(name), 'dist.integrity');
    if (remote !== undefined && remote !== integrity)
      throw new Error(exact(name) + ' already has different contents.');
    let result;
    if (!remote) {
      result = npm(
        [
          'publish',
          resolve(directory, filename),
          '--access',
          'public',
          '--tag',
          'latest',
          '--ignore-scripts',
        ],
        'inherit',
      );
    } else if (latest !== version) {
      result = npm(['dist-tag', 'add', exact(name), 'latest'], 'inherit');
    }
    if (result && result.status !== 0) throw new Error('Publishing ' + exact(name) + ' failed.');
    if (viewString(exact(name), 'dist.integrity') !== integrity || latestTag(name) !== version) {
      throw new Error(
        'Registry did not return the frozen integrity and latest tag for ' + exact(name),
      );
    }
    console.log(exact(name) + ' verified on the npm registry.');
  }
} finally {
  rmSync(config, { recursive: true, force: true });
}
