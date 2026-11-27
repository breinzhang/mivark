import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const directory = process.argv[2];
const { packed, version } = JSON.parse(readFileSync(resolve(directory, 'packages.json'), 'utf8'));

function viewString(spec, field) {
  const result = spawnSync('npm', ['view', spec, field, '--json', '--prefer-online'], {
    encoding: 'utf8',
  });
  if (result.error) throw result.error;
  const output = result.stdout.trim();
  if (result.status === 0) {
    const data = output ? JSON.parse(output) : undefined;
    // npm 12 wraps scalar results in arrays. Both queries expect at most one string.
    const value = Array.isArray(data) && data.length <= 1 ? data[0] : data;
    if (value === undefined || typeof value === 'string') return value;
    throw new Error(`Unexpected npm view result for ${spec} ${field}: expected a single string.`);
  }
  if (JSON.parse(output || '{}').error?.code === 'E404') return undefined;
  throw new Error(`npm view failed for ${spec}: ${result.stderr.trim()}`);
}

const next = version.split('.').map(Number);
const pending = packed.filter(({ name, integrity }) => {
  const latest = viewString(name, 'dist-tags.latest');
  if (latest) {
    const parts = latest.split(/[+-]/, 1)[0].split('.').map(Number);
    if (parts.map((part, index) => part - next[index]).find(Boolean) > 0) {
      throw new Error(`Refusing to release ${name}@${version} after ${latest}.`);
    }
  }
  const remote = viewString(`${name}@${version}`, 'dist.integrity');
  if (remote === undefined) return true;
  if (remote !== integrity) throw new Error(`${name}@${version} already has different contents.`);
  console.log(`${name}@${version} already published with matching contents.`);
  return false;
});

// The index lists platform packages before the CLI that depends on them.
for (const { filename } of pending) {
  const result = spawnSync(
    'npm',
    [
      'publish',
      resolve(directory, filename),
      '--access',
      'public',
      '--tag',
      'latest',
      '--ignore-scripts',
    ],
    { stdio: 'inherit' },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Publishing ${filename} failed.`);
}
