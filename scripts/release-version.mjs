import { readFileSync, writeFileSync } from 'node:fs';

const files = [
  ['package.json', /^( {2}"version": ")([^"]+)(")/m],
  ['package-lock.json', /^( {2}"version": ")([^"]+)(")/m],
  ['package-lock.json', /^( {6}"version": ")([^"]+)(")/m],
  ['src-tauri/tauri.conf.json', /^( {2}"version": ")([^"]+)(")/m],
  ['src-tauri/Cargo.toml', /^(version = ")([^"]+)(")/m],
  ['src-tauri/Cargo.lock', /^(name = "mivark"\r?\nversion = ")([^"]+)(")/m],
];
const sources = new Map(files.map(([file]) => [file, readFileSync(file, 'utf8')]));
const versions = files.map(([file, pattern]) => sources.get(file).match(pattern)?.[2]);

function stableVersion(value) {
  return (
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value) &&
    value.split('.').every((part) => Number(part) <= 65535)
  );
}

const current = versions[0];
if (!stableVersion(current) || versions.some((version) => version !== current)) {
  throw new Error('Release version is invalid or inconsistent across npm, Cargo and Tauri.');
}

const next = process.argv[2];
if (next === undefined) {
  console.log(current);
} else {
  if (!stableVersion(next)) throw new Error('Use a stable version in X.Y.Z format.');
  const oldParts = current.split('.').map(Number);
  const order = next
    .split('.')
    .map((part, index) => Number(part) - oldParts[index])
    .find(Boolean);
  if (!(order > 0)) throw new Error(`The next version must be greater than ${current}.`);
  for (const [file, pattern] of files) {
    sources.set(
      file,
      sources.get(file).replace(pattern, (_, start, _old, end) => start + next + end),
    );
  }
  for (const [file, contents] of sources) writeFileSync(file, contents);
  console.log(`${current} → ${next}`);
}
