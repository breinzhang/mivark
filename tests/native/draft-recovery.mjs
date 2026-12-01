// Run in a logged-in macOS desktop session with Node 22 and the Tauri prerequisites.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import process from 'node:process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, URL } from 'node:url';
import { createServer } from 'vite';

assert.equal(process.platform, 'darwin');
const root = fileURLToPath(new URL('../../', import.meta.url));
assert.equal(await fs.realpath(process.cwd()), await fs.realpath(root));
const runId = randomUUID();
const identifier = `dev.example.mivark.draft-smoke-${runId}`;
const output = path.join(root, 'outputs');
await fs.mkdir(output, { recursive: true });
const sandbox = await fs.mkdtemp(path.join(output, 'draft-smoke-'));
const home = path.join(sandbox, 'home');
const appData = path.join(home, 'Library', 'Application Support', identifier);
const data = path.join(appData, 'drafts');
const legacySession = path.join(appData, 'session', 'unsaved-session.json');
const target = path.join(root, 'src-tauri', 'target');
const cargoProfile = 'draft-smoke';
const source = path.join(sandbox, 'source');
await fs.mkdir(home, { recursive: true });
await fs.mkdir(source, { recursive: true });

const endpoint = `/__draft-smoke-${runId}/`;
const waiting = new Map();
const polling = new Map();
function deliver(label) {
  const req = waiting.get(label);
  const reply = polling.get(label);
  if (!req || !reply || req.delivered) return;
  req.delivered = true;
  reply({ name: req.name, args: req.args });
}
const plugin = {
  name: 'mivark-native-draft-smoke',
  transform(code, id) {
    if (id === path.join(root, 'src/main.tsx')) {
      const driver = `/tests/native/draft-recovery-driver.mjs?smoke=${runId}`;
      return `${code}\nimport ${JSON.stringify(driver)};`;
    }
    if (id === path.join(root, 'src/shared/ipc.ts')) {
      // Call the real native command immediately. The driver can hold its
      // reply to put a new editor transaction between disk write and ack.
      const original = 'internals.invoke(cmd, args[0])';
      assert(code.includes(original));
      return code.replace(
        original,
        `(window.mivarkSmokeReply ? window.mivarkSmokeReply(cmd, ${original}) : ${original})`,
      );
    }
  },
  configureServer(server) {
    server.middlewares.use((req, res, next) => {
      if (!req.url?.startsWith(endpoint)) return next();
      const label = req.url.slice(endpoint.length);
      const pending = waiting.get(label);
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'POST' && pending?.delivered) {
        let body = '';
        req.on('data', (chunk) => (body += chunk));
        req.on('end', () => {
          waiting.delete(label);
          const { error, value } = JSON.parse(body);
          if (error) pending.reject(new Error(`${pending.name} in ${label}\n${error}`));
          else pending.resolve(value);
          res.end('{}');
        });
      } else {
        let timeout;
        const reply = (value) => {
          globalThis.clearTimeout(timeout);
          polling.delete(label);
          res.end(JSON.stringify(value));
        };
        timeout = globalThis.setTimeout(() => reply(null), 2000);
        polling.set(label, reply);
        res.on('close', () => {
          globalThis.clearTimeout(timeout);
          if (polling.get(label) === reply) polling.delete(label);
        });
        deliver(label);
      }
    });
  },
};

let vite;
let app;
async function action(label, name, ...args) {
  assert(!waiting.has(label));
  const timeout = new globalThis.AbortController();
  const request = new Promise((resolve, reject) =>
    waiting.set(label, { name, args, resolve, reject }),
  );
  deliver(label);
  try {
    return await Promise.race([
      request,
      delay(20000, undefined, { signal: timeout.signal }).then(() => {
        throw new Error(
          `Timed out: ${name} in ${label} (delivered: ${waiting.get(label)?.delivered ?? false})`,
        );
      }),
    ]);
  } finally {
    timeout.abort();
    waiting.delete(label);
  }
}
const main = (name, ...args) => action('main', name, ...args);
function launch(...files) {
  assert(!app);
  app = spawn(path.join(target, cargoProfile, 'mivark'), files, {
    cwd: sandbox,
    env: { ...process.env, HOME: home, RUST_BACKTRACE: '1' },
    stdio: 'inherit',
  });
}
async function crash() {
  if (!app) return;
  const child = app;
  app = undefined;
  if (child.exitCode !== null || child.signalCode !== null) {
    throw new Error(`Native app ended unexpectedly: ${child.exitCode ?? child.signalCode}`);
  }
  assert(child.kill('SIGKILL'));
  assert.deepEqual(await once(child, 'exit'), [null, 'SIGKILL']);
}
async function quit() {
  const child = app;
  const finished = once(child, 'exit');
  const timeout = new globalThis.AbortController();
  try {
    await main('quit');
    const result = await Promise.race([finished, delay(15000, null, { signal: timeout.signal })]);
    assert.deepEqual(result, [0, null]);
    app = undefined;
  } finally {
    timeout.abort();
  }
}
async function entries() {
  const names = await fs.readdir(data).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  return Promise.all(
    names
      .filter((name) => name.endsWith('.draft'))
      .map(async (name) => {
        const file = path.join(data, name);
        const body = await fs.readFile(file);
        const end = body.indexOf(10);
        return {
          file,
          ...JSON.parse(body.subarray(0, end)),
          text: body.subarray(end + 1).toString(),
        };
      }),
  );
}
async function waitForDrafts(expected) {
  for (let attempt = 0; attempt < 150; attempt++) {
    const drafts = await entries();
    const actual = drafts.map((entry) => entry.text).sort();
    if (JSON.stringify(actual) === JSON.stringify([...expected].sort())) return drafts;
    await delay(80);
  }
  throw new Error(`Timed out waiting for drafts: ${expected}`);
}

try {
  vite = await createServer({
    root,
    cacheDir: path.join(sandbox, 'vite-cache'),
    plugins: [plugin],
    server: { host: '127.0.0.1', port: 0, hmr: false },
  });
  await vite.listen();
  const devUrl = `http://127.0.0.1:${vite.httpServer.address().port}`;
  const csp = `default-src 'self' ${devUrl}; script-src 'self' ${devUrl}; style-src 'self' 'unsafe-inline' ${devUrl}; font-src 'self' data:; img-src 'self' data: blob:; connect-src 'self' ${devUrl} ipc: http://ipc.localhost`;
  const cargo = spawn(
    'cargo',
    [
      'build',
      '--locked',
      '--manifest-path',
      'src-tauri/Cargo.toml',
      '--profile',
      cargoProfile,
      '--config',
      `profile.${cargoProfile}.inherits="dev"`,
    ],
    {
      cwd: root,
      env: {
        ...process.env,
        CARGO_TARGET_DIR: target,
        TAURI_CONFIG: JSON.stringify({
          identifier,
          productName: 'Mivark Draft Smoke',
          build: { devUrl },
          app: { security: { devCsp: csp } },
        }),
      },
      stdio: 'inherit',
    },
  );
  assert.deepEqual(await once(cargo, 'exit'), [0, null]);

  const md = path.join(source, 'named.md');
  const json = path.join(source, 'named.json');
  const changed = path.join(source, 'changed.md');
  const missing = path.join(source, 'missing.md');
  const shared = path.join(source, 'shared.md');
  const damaged = path.join(source, 'damaged.md');
  const profile = [
    [md, '\uFEFF# Original\r\n'],
    [json, '{"disk":true}\n'],
    [changed, '# Original changed\n'],
    [missing, '# Original missing\n'],
    [shared, '# Original shared\n'],
    [damaged, '# Original damaged\n'],
  ];
  await Promise.all(profile.map(([file, bytes]) => fs.writeFile(file, bytes)));

  launch(md);
  await main('edit', '# Draft Markdown\n');
  await main('open', json);
  await main('edit', '{"draft":true}\n');
  await main('untitled', 'Untitled draft\n');
  for (const [file, text] of [
    [changed, 'Changed draft\n'],
    [missing, 'Missing draft\n'],
    [shared, 'Shared first\n'],
    [damaged, 'Damaged draft\n'],
  ]) {
    await main('open', file);
    await main('edit', text);
  }
  await main('openFolderWindow', source);
  await action('main-1', 'open', shared);
  await action('main-1', 'editInBackground', 'Shared second\n');
  const persisted = await waitForDrafts([
    '# Draft Markdown\n',
    '{"draft":true}\n',
    'Untitled draft\n',
    'Changed draft\n',
    'Missing draft\n',
    'Shared first\n',
    'Shared second\n',
    'Damaged draft\n',
  ]);
  assert.equal(persisted.filter((entry) => entry.document.file?.path === shared).length, 2);
  assert(persisted.every((entry) => entry.savedAtMs > 0));
  assert.equal((await main('list')).length, 0);
  await crash();
  await fs.writeFile(changed, '# External replacement\r\n');
  await fs.unlink(missing);
  const damagedEntry = persisted.find((entry) => entry.document.file?.path === damaged);
  const valid = await fs.readFile(damagedEntry.file);
  valid[valid.length - 2] = 88;
  await fs.writeFile(damagedEntry.file, valid);

  launch();
  await main('verifyStartup', 8);
  await main('autoSave', true);
  const restoredMd = await main('restore', 'named.md');
  assert.deepEqual(
    [restoredMd.text, restoredMd.bom, restoredMd.eol, restoredMd.dirty, restoredMd.conflict],
    ['# Draft Markdown\n', true, 'crlf', true, null],
  );
  assert.equal((await main('restore', 'named.json')).text, '{"draft":true}\n');
  assert.equal((await main('restore', '未命名文档')).text, 'Untitled draft\n');
  assert.equal((await main('restore', 'changed.md')).conflict, 'changed');
  assert.equal((await main('review')).disk, '# External replacement\n');
  assert.equal((await main('restore', 'missing.md')).conflict, 'missing');
  assert.match((await main('review')).text, /已删除或移动/);
  const first = await main('restore', 'shared.md');
  const second = await main('restore', 'shared.md');
  assert.deepEqual([first.text, second.text].sort(), ['Shared first\n', 'Shared second\n']);
  assert.notEqual(first.id, second.id);
  await main('discardTab');
  await main('corrupt', 'damaged.md');
  await main('discard', 'damaged.md');
  assert.equal((await main('list')).length, 0);
  for (const [file, bytes] of profile.filter(([file]) => file !== missing && file !== changed))
    assert.deepEqual(await fs.readFile(file), Buffer.from(bytes));
  assert.deepEqual(await fs.readFile(changed), Buffer.from('# External replacement\r\n'));
  await assert.rejects(fs.stat(missing), { code: 'ENOENT' });
  console.log(
    'PASS native restart, Markdown/BOM/CRLF, JSON, untitled, changed/missing conflict, two windows, corrupt read, source bytes',
  );

  // First save the recovered content while a newer edit arrives before the native reply.
  await main('autoSave', false);
  await main('open', md);
  const latest = await main('saveWithConcurrentEdit', '# Newer edit\n');
  assert(latest.dirty);
  assert.deepEqual(await fs.readFile(md), Buffer.from('\uFEFF# Draft Markdown\r\n'));
  const remaining = await waitForDrafts([
    '# Newer edit\n',
    '{"draft":true}\n',
    'Untitled draft\n',
    'Changed draft\n',
    'Missing draft\n',
    first.text,
  ]);
  assert.equal(
    remaining.find((entry) => entry.text === '# Newer edit\n').document.file.fileToken,
    latest.token,
  );
  await crash();

  launch();
  await main('verifyStartup', 6);
  const recoveryList = await main('list');
  assert(!recoveryList.some((entry) => entry.name === 'damaged.md' || entry.id === second.id));
  const rebased = await main('restore', 'named.md');
  assert.equal(rebased.text, '# Newer edit\n');
  assert.equal(rebased.conflict, null);
  assert(await main('save'));
  assert.deepEqual(await fs.readFile(md), Buffer.from('\uFEFF# Newer edit\r\n'));
  assert(!(await entries()).some((entry) => entry.document.file?.path === md));
  await main('setDrafts', false);
  await main('untitled', 'Checkpoint preference');
  await delay(1200);
  assert(!(await entries()).some((entry) => entry.text === 'Checkpoint preference'));
  await main('setDrafts', true);
  await waitForDrafts([
    '{"draft":true}\n',
    'Untitled draft\n',
    'Changed draft\n',
    'Missing draft\n',
    first.text,
    'Checkpoint preference',
  ]);
  await main('discardTab');
  assert(!(await entries()).some((entry) => entry.text === 'Checkpoint preference'));
  console.log('PASS disabling and re-enabling automatic checkpoints in Settings');
  console.log(
    'PASS concurrent edit persisted on new base, discard survived restart, successful save cleared its draft',
  );
  // The real close command must preserve Hot Exit even if the checkpoint
  // is older because automatic checkpoints were disabled before the last edit.
  const hot = path.join(source, 'hot.md');
  const hotOriginal = Buffer.from('\uFEFF# Hot Exit source\r\n');
  await fs.writeFile(hot, hotOriginal);
  await main('open', hot);
  await main('edit', '# Older checkpoint\n');
  await waitForDrafts([
    '{"draft":true}\n',
    'Untitled draft\n',
    'Changed draft\n',
    'Missing draft\n',
    first.text,
    '# Older checkpoint\n',
  ]);
  await main('setDrafts', false);
  await main('edit', '# Explicit exit draft\n');
  await quit();
  const storedHot = JSON.parse(await fs.readFile(legacySession, 'utf8')).windows.main.tabs.find(
    (tab) => tab.path === hot,
  );
  assert(storedHot.draftId && storedHot.checkpointVersion);
  assert.equal(storedHot.text, '# Explicit exit draft\n');

  launch();
  const [explicit] = await main('waitForTabs', ['# Explicit exit draft\n']);
  await main('verifyStartup', 5);
  assert.equal((await main('tabsForPath', hot)).length, 1);
  assert.equal((await main('list')).filter((entry) => entry.name === 'hot.md').length, 0);
  assert.deepEqual([explicit.id, explicit.bom, explicit.eol], [storedHot.draftId, true, 'crlf']);
  assert.deepEqual(await fs.readFile(hot), hotOriginal);
  await main('setDrafts', true);
  await main('edit', '# Newer crash checkpoint\n');
  await waitForDrafts([
    '{"draft":true}\n',
    'Untitled draft\n',
    'Changed draft\n',
    'Missing draft\n',
    first.text,
    '# Newer crash checkpoint\n',
  ]);
  await crash();

  launch();
  await main('verifyStartup', 6);
  const crashRows = (await main('list')).filter((entry) => entry.name === 'hot.md');
  assert.equal(crashRows.length, 1);
  assert.equal(crashRows[0].id, storedHot.draftId);
  // The shell may reopen the last file as a clean tab. The older Hot Exit
  // text must not also restore as a dirty tab or duplicate the recovery row.
  assert.equal((await main('tabsForPath', hot)).filter((tab) => tab.dirty).length, 0);
  const hotRecovered = await main('restore', 'hot.md');
  assert.equal(hotRecovered.text, '# Newer crash checkpoint\n');
  assert.equal((await main('tabsForPath', hot)).length, 1);
  assert.deepEqual(await fs.readFile(hot), hotOriginal);
  assert(await main('save'));
  assert.deepEqual(await fs.readFile(hot), Buffer.from('\uFEFF# Newer crash checkpoint\r\n'));
  await assert.rejects(fs.stat(legacySession), { code: 'ENOENT' });
  await crash();
  console.log('PASS Hot Exit and newer crash checkpoint restore once, with byte-exact source');

  // Seed the on-disk schema produced by 0.1.6, with no draft IDs.
  const legacy = path.join(source, 'legacy.md');
  const legacyOriginal = Buffer.from('\uFEFF# Legacy source\r\n');
  await fs.writeFile(legacy, legacyOriginal);
  const named = {
    kind: 'markdown',
    path: legacy,
    displayName: 'legacy.md',
    fileToken: createHash('sha256').update(legacyOriginal).digest('hex'),
    sizeBytes: legacyOriginal.length,
    modifiedAtMs: 0,
    eol: 'crlf',
    hasBom: true,
    mixedEol: false,
    mode: 'source',
    jsonMode: 'raw',
    pinned: true,
    active: true,
  };
  await fs.mkdir(path.dirname(legacySession), { recursive: true });
  await fs.writeFile(
    legacySession,
    JSON.stringify({
      version: 1,
      windows: {
        main: { version: 1, workspaceDir: null, tabs: [{ ...named, text: 'Legacy window one' }] },
        'main-1': {
          version: 1,
          workspaceDir: null,
          tabs: [
            { ...named, text: 'Legacy window two' },
            {
              ...named,
              path: null,
              displayName: null,
              fileToken: null,
              text: 'Legacy untitled',
              active: false,
            },
          ],
        },
      },
    }),
  );
  launch();
  const legacyTabs = await main('waitForTabs', [
    'Legacy window one',
    'Legacy window two',
    'Legacy untitled',
  ]);
  await main('verifyStartup', 5);
  assert.equal((await main('tabsForPath', legacy)).length, 2);
  assert.equal(new Set(legacyTabs.map((tab) => tab.id)).size, 3);
  assert.deepEqual(await fs.readFile(legacy), legacyOriginal);
  console.log('PASS 0.1.6 on-disk session restores both windows and an untitled tab');
} finally {
  try {
    await crash();
  } finally {
    await vite?.close();
    await fs.rm(sandbox, { recursive: true, force: true });
  }
}
