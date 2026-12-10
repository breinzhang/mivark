import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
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

import {
  findMacInstall,
  installWindows,
  launchWindows,
  platformError,
  readMacApp,
  verifiedPayload,
} from '../../packaging/npm-cli/bin/install.mjs';

test(
  'Windows install reaches Setup without a registered desktop app',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const base = await mkdtemp(path.join(tmpdir(), 'mivark-windows-install-'));
    t.after(() => rm(base, { recursive: true, force: true }));
    const identity = {
      productName: 'Mivark Launcher Test ' + randomUUID(),
      publisher: 'Mivark Launcher Test',
      appIdentifier: 'io.test.mivark',
      version: '0.1.11',
    };
    await assert.rejects(
      installWindows(
        identity,
        async (kind) => {
          assert.equal(kind, 'setupExe');
          return { file: 'setup.exe' };
        },
        {
          base,
          setup: async (file) => {
            assert.equal(file, 'setup.exe');
            return 1;
          },
        },
      ),
      /Setup 已取消或未完成安装/,
    );
  },
);

test('Windows Setup and CLI launch share a lock and accept the app started by Setup', async (t) => {
  const base = await mkdtemp(path.join(tmpdir(), 'mivark-windows-launch-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const identity = { productName: 'Mivark', appIdentifier: 'io.test.mivark', version: '0.1.11' };
  const installed = { path: path.join(base, 'Installed', 'mivark.exe'), version: identity.version };
  const renamed = path.join(base, 'renamed-older.exe');
  let running = [renamed];
  let found = null;
  const ops = { base, find: () => found, running: () => running };
  const payload = async (kind) => {
    assert.equal(kind, 'setupExe');
    return { file: 'setup.exe' };
  };
  await assert.rejects(installWindows(identity, payload, ops), /renamed-older\.exe/);
  running = [];
  let startSetup;
  let finishSetup;
  const setupStarted = new Promise((resolve) => {
    startSetup = resolve;
  });
  const installation = installWindows(identity, payload, {
    ...ops,
    setup: async (file) => {
      assert.equal(file, 'setup.exe');
      startSetup();
      await new Promise((resolve) => {
        finishSetup = resolve;
      });
      found = installed;
      running = [installed.path];
      return 0;
    },
  });
  await setupStarted;
  let launched = false;
  const launch = launchWindows(identity, payload, ['notes.md'], {
    ...ops,
    open: async (file, args, portable) => {
      assert.equal(file, installed.path);
      assert.deepEqual(args, ['notes.md']);
      assert.equal(portable, false);
      launched = true;
    },
  });
  assert.equal(launched, false);
  finishSetup();
  assert.deepEqual(await installation, installed);
  await launch;
  assert.equal(launched, true);

  found = null;
  running = [];
  await assert.rejects(
    installWindows(identity, payload, {
      ...ops,
      setup: async () => {
        found = installed;
        running = [renamed];
        return 0;
      },
    }),
    /renamed-older\.exe/,
  );
  found = null;
  running = [];
  let startPortable;
  let finishPortable;
  const portableStarted = new Promise((resolve) => {
    startPortable = resolve;
  });
  const portable = launchWindows(
    identity,
    async (kind) => {
      assert.equal(kind, 'portableExe');
      return { file: renamed };
    },
    [],
    {
      ...ops,
      open: async (file, args, isPortable) => {
        assert.equal(file, renamed);
        assert.deepEqual(args, []);
        assert.equal(isPortable, true);
        startPortable();
        await new Promise((resolve) => {
          finishPortable = resolve;
        });
        running = [file];
      },
    },
  );
  await portableStarted;
  const installing = assert.rejects(installWindows(identity, payload, ops), /renamed-older\.exe/);
  finishPortable();
  await portable;
  await installing;
});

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

test('platform notices distinguish Rosetta from an Intel Mac', () => {
  const resolver = (_, args) => {
    assert.deepEqual(args, ['-in', 'sysctl.proc_translated']);
    return { stdout: '1\n', status: 0 };
  };
  assert.match(platformError('darwin', 'x64', resolver), /Rosetta.*arm64 Node/);
  assert.match(
    platformError('darwin', 'x64', () => ({ stdout: '' })),
    /Intel Mac.*v0.1.10/,
  );
  assert.match(platformError('linux', 'arm64'), /不支持的平台 linux-arm64/);
});

test('the current-user app is preferred and identity, architecture and signature are checked', () => {
  const identity = {
    appIdentifier: 'io.github.breinzhang.mivark.preview',
    productName: 'Mivark Preview',
  };
  const candidate = path.join('/Users/example', 'Applications', 'Mivark Preview.app');
  const run = (command, args) => {
    if (command.endsWith('/plutil')) {
      return {
        status: 0,
        stdout: {
          CFBundleIdentifier: identity.appIdentifier,
          CFBundleExecutable: 'mivark',
          CFBundleShortVersionString: '0.3.0',
        }[args[1]],
      };
    }
    if (command.endsWith('/lipo')) return { status: 0, stdout: 'arm64\n' };
    return { status: 0 };
  };
  assert.deepEqual(readMacApp(candidate, identity, run), { path: candidate, version: '0.3.0' });
  assert.equal(
    readMacApp(candidate, { ...identity, appIdentifier: 'other.identifier' }, run),
    null,
  );
  assert.equal(
    readMacApp(candidate, identity, (exe, args) =>
      exe.endsWith('/lipo') ? { status: 0, stdout: 'x86_64\n' } : run(exe, args),
    ),
    null,
  );
  assert.equal(
    readMacApp(candidate, identity, (exe, args) =>
      exe.endsWith('/codesign') ? { status: 1 } : run(exe, args),
    ),
    null,
  );
  assert.equal(
    findMacInstall(identity, '/Users/example', (app) => ({ path: app })).path,
    candidate,
  );
  assert.equal(
    findMacInstall(identity, '/Users/example', (app) => (app === candidate ? null : { path: app }))
      .path,
    path.join('/Applications', 'Mivark Preview.app'),
  );
});

test('Windows launch and Setup verify only the selected payload, using the exact package identity', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'mivark-dual-payload-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const identity = {
    appIdentifier: 'io.github.breinzhang.mivark',
    productName: 'Mivark',
    publisher: 'github',
    version: '0.2.0',
  };
  const executable = path.join(root, 'Mivark.exe');
  await writeFile(executable, 'portable bytes');
  const manifest = {
    ...identity,
    schema: 2,
    platform: 'win32',
    arch: 'x64',
    artifacts: {
      portableExe: { file: 'Mivark.exe', sha256: await sha256File(executable) },
      setupExe: { file: '../invalid.exe', sha256: '0'.repeat(64) },
    },
  };
  assert.equal(
    (await verifiedPayload(root, manifest, identity, 'win32', 'x64', 'portableExe')).file,
    executable,
  );
  await assert.rejects(
    verifiedPayload(root, manifest, identity, 'win32', 'x64', 'setupExe'),
    /载荷/,
  );
  await assert.rejects(
    verifiedPayload(
      root,
      manifest,
      { ...identity, publisher: 'other' },
      'win32',
      'x64',
      'portableExe',
    ),
    /身份/,
  );
  await writeFile(executable, 'changed');
  await assert.rejects(
    verifiedPayload(root, manifest, identity, 'win32', 'x64', 'portableExe'),
    /完整性/,
  );
});
