import assert from 'node:assert/strict';
import process from 'node:process';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  launchDetached,
  prepareMacCache,
  runChecked,
  sha256File,
  withCacheLock,
} from '../../packaging/npm-cli/bin/runtime.mjs';

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'mivark-launcher-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const zipPath = path.join(root, 'payload.zip');
  await writeFile(zipPath, 'payload');
  const manifest = { version: '0.1.0', arch: 'arm64', sha256: await sha256File(zipPath) };
  let extracts = 0;
  const run = (command, args) => {
    if (command === 'ditto') {
      extracts++;
      const app = path.join(args.at(-1), 'Mivark.app');
      mkdirSync(app);
      writeFileSync(path.join(app, 'binary'), 'original');
    }
  };
  return { zipPath, cacheBase: path.join(root, 'cache'), manifest, run, extracts: () => extracts };
}

test('concurrent first launches publish one complete cache and reuse it', async (t) => {
  const f = await fixture(t);
  const results = await Promise.all(Array.from({ length: 4 }, () => prepareMacCache(f)));
  assert.equal(new Set(results).size, 1);
  assert.equal(f.extracts(), 1);
  assert.equal(await readFile(path.join(results[0], 'binary'), 'utf8'), 'original');
  assert.deepEqual(
    (await readdir(f.cacheBase)).filter((name) => name.startsWith('.')),
    [],
  );
});

test('damaged and missing bundles rebuild despite a valid stamp', async (t) => {
  const f = await fixture(t);
  const app = await prepareMacCache(f);
  await writeFile(path.join(app, 'binary'), 'damaged');
  await prepareMacCache(f);
  assert.equal(await readFile(path.join(app, 'binary'), 'utf8'), 'original');
  await rm(app, { recursive: true });
  await prepareMacCache(f);
  assert.equal(f.extracts(), 3);
});

test('same-version different payload uses a distinct cache', async (t) => {
  const f = await fixture(t);
  const old = await prepareMacCache(f);
  await writeFile(f.zipPath, 'new payload');
  f.manifest.sha256 = await sha256File(f.zipPath);
  assert.notEqual(await prepareMacCache(f), old);
  assert.equal(await readFile(path.join(old, 'binary'), 'utf8'), 'original');
});

test('corrupt payload never extracts or launches', async (t) => {
  const f = await fixture(t);
  await writeFile(f.zipPath, 'tampered');
  await assert.rejects(prepareMacCache(f), /完整性/);
  assert.equal(f.extracts(), 0);
});

test('extraction/signature failure preserves old cache and cleans staging/lock', async (t) => {
  for (const failingCommand of ['ditto', 'codesign']) {
    const f = await fixture(t);
    const app = await prepareMacCache(f);
    await writeFile(path.join(app, 'binary'), 'keep until replacement verified');
    const run = (command, args) => {
      if (command === failingCommand) throw new Error('injected failure');
      f.run(command, args);
    };
    await assert.rejects(prepareMacCache({ ...f, run }), /injected/);
    assert.equal(
      await readFile(path.join(app, 'binary'), 'utf8'),
      'keep until replacement verified',
    );
    assert.equal((await readdir(f.cacheBase)).length, 1);
  }
});

test('abandoned lock times out without stealing it', async (t) => {
  const f = await fixture(t);
  await mkdir(f.cacheBase);
  const lock = path.join(f.cacheBase, 'held.lock');
  await mkdir(lock);
  await assert.rejects(
    withCacheLock(lock, () => assert.fail('must not run'), 1),
    /等待缓存锁超时/,
  );
  assert.deepEqual(await readdir(f.cacheBase), ['held.lock']);
});

test('launch command errors and nonzero exits are reported', () => {
  assert.throws(() => runChecked(process.execPath, ['-e', 'process.exit(7)']), /失败/);
  assert.throws(() => runChecked('/nonexistent/mivark-test', []), /失败/);
});

test('detached launch waits for spawn and reports creation errors', async () => {
  let unref = false;
  await launchDetached('app', ['a b', '中文'], (exe, args, opts) => {
    assert.equal(exe, 'app');
    assert.deepEqual(args, ['a b', '中文']);
    assert.equal(opts.shell, undefined);
    const child = new EventEmitter();
    child.unref = () => {
      unref = true;
    };
    Promise.resolve().then(() => child.emit('spawn'));
    return child;
  });
  assert.equal(unref, true);
  await assert.rejects(
    launchDetached('missing', [], () => {
      const child = new EventEmitter();
      Promise.resolve().then(() => child.emit('error', new Error('ENOENT')));
      return child;
    }),
    /ENOENT/,
  );
});

test('failed promotion restores the previous cache', async (t) => {
  const f = await fixture(t);
  const app = await prepareMacCache(f);
  await writeFile(path.join(app, 'binary'), 'previous');
  const renameCache = async (from, to) => {
    if (path.basename(from).startsWith('.mivark-stage-')) throw new Error('promotion failed');
    return rename(from, to);
  };
  await assert.rejects(prepareMacCache({ ...f, renameCache }), /promotion failed/);
  assert.equal(await readFile(path.join(app, 'binary'), 'utf8'), 'previous');
  assert.equal((await readdir(f.cacheBase)).length, 1);
});
