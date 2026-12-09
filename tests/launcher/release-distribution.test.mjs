import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import {
  production,
  tauriConfig,
  verifyBuildIdentity,
  verifyUpdaterKey,
} from '../../scripts/release-config.mjs';
import { buildMatrix, releaseFilename, releaseTargets } from '../../scripts/release-targets.mjs';
import { verifyReleaseSignature } from '../../scripts/release-signature.mjs';

const fixture = (file) =>
  readFileSync(new URL('../../src-tauri/tests/fixtures/updater/' + file, import.meta.url), 'utf8');
const version = '9.8.7';
const publicKey =
  'dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDNBNDVBRTA4RkI4MUQ1MkEKUldRcTFZSDdDSzVGT2gxcWlWODFEbFFHVndvNzNTeHZ5VDR5T2hUYnMwcFVRM2lFY3h6UXRRN0QK';

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'mivark-release-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('release matrix and public signature gate accept exactly the supported final assets', () => {
  assert.deepEqual(
    buildMatrix().include.map(({ target }) => target),
    ['aarch64-apple-darwin', 'x86_64-pc-windows-msvc'],
  );
  Object.keys(releaseTargets).forEach((key, index) => {
    const target = releaseTargets[key];
    const signature = fixture(index === 0 ? 'macos.sig' : 'windows.sig');
    const pubkey = fixture('minisign.pub');
    const file = 'Mivark-' + version + '-' + key + target.updaterExtension;
    const bytes = Buffer.from('Mivark ' + key + ' fixture\n');
    verifyReleaseSignature(bytes, pubkey, signature, version, file);
    assert.throws(
      () => verifyReleaseSignature(Buffer.from('changed'), pubkey, signature, version, file),
      /verification failed/,
    );
    assert.throws(
      () => verifyReleaseSignature(bytes, pubkey, signature, '9.9.0', file),
      /signed version/,
    );
    assert.throws(
      () => verifyReleaseSignature(bytes, pubkey, signature, version, 'old-' + file),
      /signed file/,
    );
  });
});

test('build, assembly and replay use the shipped production updater key contract', () => {
  assert.doesNotThrow(() => verifyUpdaterKey('production', publicKey));
  assert.throws(
    () => verifyUpdaterKey('production', fixture('minisign.pub')),
    /public production key/,
  );
  assert.throws(() => verifyUpdaterKey('preview', publicKey), /own updater key/);
  const decoded = Buffer.from(publicKey, 'base64').toString().split('\n');
  const raw = Buffer.from(decoded[1], 'base64');
  raw[2] ^= 1;
  decoded[1] = raw.toString('base64');
  const alternateKeyId = Buffer.from(decoded.join('\n')).toString('base64');
  assert.throws(() => verifyUpdaterKey('preview', alternateKeyId), /own updater key/);
  assert.throws(() => verifyUpdaterKey('production', alternateKeyId), /public production key/);
  const preview = { ...production, productName: 'Mivark Preview' };
  assert.deepEqual(
    tauriConfig(preview, fixture('minisign.pub'), 'preview', 'win32-x64').bundle.fileAssociations,
    [],
  );
  assert.equal(
    tauriConfig(production, publicKey, 'production', 'win32-x64').bundle.fileAssociations,
    undefined,
  );
  const wrongKey = fixture('minisign.pub');
  const keyHash = createHash('sha256').update(Buffer.from(wrongKey.trim(), 'base64')).digest('hex');
  assert.throws(
    () =>
      verifyBuildIdentity(
        { profile: 'production', identity: production, keyHash },
        production,
        wrongKey,
        'production',
      ),
    /public production key/,
  );
});

test(
  'frozen distribution verifies and replays only from its original Actions artifact',
  {
    skip: process.platform === 'win32',
  },
  (t) => {
    const root = workspace(t);
    const release = join(root, 'release');
    const output = join(root, 'output');
    mkdirSync(release);
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const env = {
      ...process.env,
      VERSION: version,
      RELEASE_PROFILE: 'preview',
      EFFECTIVE_NPM_SCOPE: '@preview-test',
      EFFECTIVE_APP_IDENTIFIER: 'io.github.breinzhang.mivark.preview',
      EFFECTIVE_PRODUCT_NAME: 'Mivark Preview',
      EFFECTIVE_PUBLISHER: 'Mivark Preview',
      EFFECTIVE_GITHUB_REPOSITORY: 'preview/mivark',
      MIVARK_UPDATE_REGISTRY: 'https://preview.example/npm/',
      TAURI_UPDATER_PUBKEY: fixture('minisign.pub'),
      GITHUB_SHA: sha,
      GITHUB_RUN_ID: '42',
      GITHUB_RUN_ATTEMPT: '1',
      SOURCE_SHA: sha,
      SOURCE_RUN_ID: '42',
    };
    for (const [key, target] of Object.entries(releaseTargets)) {
      const prefix = 'Mivark-' + version + '-' + key;
      for (const extension of target.extensions)
        writeFileSync(join(release, prefix + extension), 'fixture ' + extension);
      const update = join(release, prefix + target.updaterExtension);
      writeFileSync(update, 'Mivark ' + key + ' fixture\n');
      writeFileSync(
        update + '.sig',
        fixture(key.startsWith('darwin') ? 'macos.sig' : 'windows.sig'),
      );
      execFileSync(
        process.execPath,
        ['scripts/release-config.mjs', 'record', join(release, key + '.build.json')],
        {
          env: { ...env, TARGET: target.target },
        },
      );
    }
    const distribution = (mode, ...args) =>
      execFileSync(process.execPath, ['scripts/release-distribution.mjs', mode, ...args], {
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    distribution('assemble', release, output);
    distribution('verify', output);
    execFileSync(process.execPath, [
      'tests/native/release-smoke.mjs',
      'verify',
      output,
      version,
      '@preview-test',
    ]);

    const scripts = fileURLToPath(new URL('../../scripts/', import.meta.url));
    symlinkSync(scripts, join(root, 'scripts'));
    const shell = (name, source) => {
      const file = join(root, name);
      writeFileSync(file, '#!' + process.execPath + '\n' + source);
      chmodSync(file, 0o755);
    };
    shell(
      'git',
      `
const assert = require('node:assert/strict');
const args = process.argv.slice(2);
if (args[0] === 'merge-base') assert.deepEqual(args, ['merge-base', '--is-ancestor', '${sha}', 'origin/main']);
else {
  assert.deepEqual(args, ['show', '${sha}:package.json']);
  console.log(JSON.stringify({ version: '${version}' }));
}
`,
    );
    shell(
      'gh',
      `
const assert = require('node:assert/strict');
const { cpSync } = require('node:fs');
const args = process.argv.slice(2);
const run = 'repos/preview/mivark/actions/runs/42';
const artifact = 'distribution-v${version}-${sha}';
if (args[1] === run) console.log(JSON.stringify({
  workflow_id: 52, head_repository: { full_name: 'preview/mivark' },
  head_branch: 'main', status: 'completed', event: 'push', head_sha: '${sha}',
}));
else if (args[1] === 'repos/preview/mivark/actions/workflows/release.yml') console.log('52');
else if (args[2] === run + '/jobs?filter=all&per_page=100') console.log('56');
else if (args[2] === run + '/artifacts?per_page=100') {
  if (process.env.MIVARK_TEST_ARTIFACT === 'available') console.log(artifact);
  if (process.env.MIVARK_TEST_ARTIFACT === 'mismatched') console.log(artifact + '-other');
} else {
  assert.deepEqual(args, ['run', 'download', '42', '--name', artifact, '--dir', 'distribution']);
  assert.equal(process.env.MIVARK_TEST_ARTIFACT, 'available');
  cpSync('output', 'distribution', { recursive: true });
}
`,
    );
    const downloaded = join(root, 'distribution');
    const envFile = join(root, 'publish.env');
    const runPublishGate = (replay, artifact) => {
      writeFileSync(envFile, '');
      return execFileSync('bash', ['scripts/release-replay.sh'], {
        cwd: root,
        env: {
          ...env,
          PATH: root + delimiter + process.env.PATH,
          GH_REPO: 'preview/mivark',
          GITHUB_ENV: envFile,
          GITHUB_SHA: replay ? '0'.repeat(40) : sha,
          GITHUB_RUN_ID: replay ? '123' : '42',
          REPLAY_RUN_ID: replay ? '42' : '',
          VERSION: replay ? '' : version,
          MIVARK_TEST_ARTIFACT: artifact,
        },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    };
    cpSync(output, downloaded, { recursive: true });
    runPublishGate(false, 'unneeded');
    const verified = readFileSync(envFile, 'utf8');
    assert.match(verified, new RegExp('SOURCE_SHA=' + sha));
    assert.match(verified, /MANIFEST_HASH=[0-9a-f]{64}/);
    rmSync(downloaded, { recursive: true });
    runPublishGate(true, 'available');
    assert.equal(readFileSync(envFile, 'utf8'), verified);
    rmSync(downloaded, { recursive: true });
    for (const artifact of ['absent', 'expired', 'mismatched']) {
      assert.throws(
        () => runPublishGate(true, artifact),
        /missing or expired.*Publish a higher version/,
      );
      assert.equal(readFileSync(envFile, 'utf8'), '');
    }

    env.MANIFEST_HASH = '0'.repeat(64);
    assert.throws(() => distribution('verify', output), /manifest hash does not match/);
    delete env.MANIFEST_HASH;
    env.SOURCE_RUN_ID = '43';
    assert.throws(() => distribution('verify', output), /metadata or file hashes/);
    env.SOURCE_RUN_ID = '42';
    env.RELEASE_PROFILE = 'production';
    assert.throws(() => distribution('verify', output), /does not match the release plan/);
    env.RELEASE_PROFILE = 'preview';
    writeFileSync(join(output, 'github', 'Mivark-' + version + '-win32-x64-setup.exe'), 'modified');
    assert.throws(() => distribution('verify', output), /metadata or file hashes/);
  },
);

test(
  'publish resumes missing packages or tags without replacing higher tags or conflicting versions',
  {
    skip: process.platform === 'win32',
  },
  (t) => {
    const root = workspace(t);
    const npm = join(root, 'npm');
    const remote = join(root, 'registry.json');
    const body = Buffer.from('local tarball bytes');
    const integrity = 'sha512-' + createHash('sha512').update(body).digest('base64');
    const packages = ['@test/mivark-updater-win32-x64', '@test/mivark'];
    const packed = packages.map((name, index) => ({
      name,
      filename: index + '.tgz',
      size: body.length,
      integrity,
    }));
    for (const { filename } of packed) writeFileSync(join(root, filename), body);
    writeFileSync(join(root, 'packages.json'), JSON.stringify({ packed, version }));
    writeFileSync(
      npm,
      '#!' +
        process.execPath +
        '\n' +
        [
          "const fs = require('node:fs');",
          "const path = require('node:path');",
          "const crypto = require('node:crypto');",
          'const [, , registryFlag, registry, userFlag, user, globalFlag, global, action, ...args] = process.argv;',
          "if (registryFlag !== '--registry' || registry !== 'https://registry.npmjs.org/' || userFlag !== '--userconfig' || globalFlag !== '--globalconfig' || fs.realpathSync(path.dirname(user)) !== process.cwd() || fs.realpathSync(path.dirname(global)) !== process.cwd()) process.exit(13);",
          'const file = process.env.MIVARK_TEST_REGISTRY;',
          "const state = JSON.parse(fs.readFileSync(file, 'utf8'));",
          'const append = (value) => { state.actions.push(value); fs.writeFileSync(file, JSON.stringify(state)); };',
          "const name = (value) => value.split('@').slice(0, 2).join('@');",
          "if (action === 'view') {",
          '  const key = name(args[0]);',
          "  if (args[1] === 'dist.integrity' && state.packages[key]?.pending) {",
          '    state.packages[key].pending = false;',
          "    append('pending ' + key);",
          "    console.log(JSON.stringify({ error: { code: 'E404' } }));",
          '    process.exit(1);',
          '  }',
          "  if (args[1] === 'dist.integrity' && !state.packages[key]?.integrity) { console.log(JSON.stringify({ error: { code: 'E404' } })); process.exit(1); }",
          "  const value = args[1] === 'dist.integrity' ? state.packages[key]?.integrity : state.packages[key]?.latest;",
          '  if (value) console.log(JSON.stringify(value));',
          "} else if (action === 'dist-tag') {",
          '  const key = name(args[1]);',
          '  state.packages[key].latest = args[1].slice(key.length + 1);',
          "  append('tag ' + key);",
          "} else if (action === 'publish') {",
          "  const index = Number(path.basename(args[0], '.tgz'));",
          '  const key = state.names[index];',
          '  if (state.fail === key) process.exit(1);',
          "  const integrity = 'sha512-' + crypto.createHash('sha512').update(fs.readFileSync(args[0])).digest('base64');",
          '  state.packages[key] = { integrity, latest: state.version, pending: key === state.delay };',
          "  append('publish ' + key);",
          '} else process.exit(14);',
        ].join('\n'),
    );
    chmodSync(npm, 0o755);
    const state = {
      actions: [],
      packages: {},
      names: packages,
      version,
      fail: packages[1],
      delay: packages[1],
    };
    const save = (state) => writeFileSync(remote, JSON.stringify(state));
    const read = () => JSON.parse(readFileSync(remote, 'utf8'));
    const run = () =>
      execFileSync(process.execPath, ['scripts/publish-npm.mjs', root], {
        env: {
          ...process.env,
          PATH: root + delimiter + process.env.PATH,
          MIVARK_TEST_REGISTRY: remote,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    save(state);
    assert.throws(run, /Publishing .* failed/);
    const partial = read();
    assert.deepEqual(partial.actions, ['publish ' + packages[0]]);
    partial.fail = null;
    partial.packages[packages[0]].latest = null;
    save(partial);
    run();
    run();
    const complete = read();
    assert.deepEqual(complete.actions, [
      'publish ' + packages[0],
      'tag ' + packages[0],
      'publish ' + packages[1],
      'pending ' + packages[1],
    ]);
    complete.packages[packages[1]].latest = '9.9.0';
    save(complete);
    assert.throws(run, /Refusing to advance/);
    complete.packages[packages[1]] = { latest: version, integrity: 'different' };
    save(complete);
    assert.throws(run, /already has different contents/);
    assert.deepEqual(read().actions, complete.actions);
  },
);

test(
  'GitHub fills a draft, verifies notes and assets, and rejects incomplete public releases',
  {
    skip: process.platform === 'win32',
  },
  (t) => {
    const root = workspace(t);
    const assets = join(root, 'github');
    const gh = join(root, 'gh');
    const remote = join(root, 'github.json');
    mkdirSync(assets);
    writeFileSync(join(assets, 'asset.exe'), 'frozen assets');
    writeFileSync(join(root, 'release-notes.md'), 'Frozen release notes\n');
    const source = '1'.repeat(40);
    const draft = {
      id: 52,
      tag_name: 'v' + version,
      prerelease: false,
      assets: [],
      draft: true,
      body: 'draft',
      source,
    };
    const saveRemote = (state) => writeFileSync(remote, JSON.stringify(state));
    const readRemote = () => JSON.parse(readFileSync(remote, 'utf8'));
    saveRemote({ ...draft, latest: 'v9.8.6' });
    writeFileSync(
      gh,
      '#!' +
        process.execPath +
        '\n' +
        [
          "const fs = require('node:fs');",
          "const { basename } = require('node:path');",
          "const { createHash } = require('node:crypto');",
          'const file = process.env.MIVARK_TEST_GITHUB;',
          "const state = JSON.parse(fs.readFileSync(file, 'utf8'));",
          'const save = () => fs.writeFileSync(file, JSON.stringify(state));',
          'const args = process.argv.slice(2);',
          'const [command, sub, id] = args;',
          "const respond = (status, body) => { console.log('HTTP/2.0 ' + status + '\\n\\n' + JSON.stringify(body)); process.exit(status === 200 ? 0 : 1); };",
          "if (command === 'api') {",
          "  if (sub === '--include' && id.includes('/commits/')) {",
          "    if (state.draft) respond(422, { message: 'No commit found for SHA: ' + state.tag_name });",
          '    respond(200, { sha: state.source });',
          '  }',
          "  if (sub === '--include' && id.endsWith('/releases/latest')) {",
          "    if (state.latest === 'network error') process.exit(1);",
          "    if (state.latest === 'auth error') respond(401, { message: 'Bad credentials' });",
          "    if (state.latest === 'malformed') respond(200, { tag_name: 'unrecognized' });",
          "    if (!state.latest) respond(404, { message: 'Not Found' });",
          '    respond(200, { tag_name: state.latest, draft: false, prerelease: false });',
          '  }',
          "  if (sub === '--paginate') {",
          '    if (state.listFails) process.exit(1);',
          "    console.log(JSON.stringify([[state, ...(state.stableWhenMissing ? [{ draft: false, prerelease: false, tag_name: 'v9.8.6' }] : [])]]));",
          "  } else if (sub.includes('/commits/')) console.log(state.source);",
          '  else console.log(JSON.stringify(state));',
          "} else if (command === 'release' && sub === 'view') {",
          '  console.log(JSON.stringify({ databaseId: state.id, isDraft: state.draft, targetCommitish: state.source }));',
          "} else if (command === 'release' && sub === 'edit') {",
          "  if (args.includes('--notes-file')) state.body = fs.readFileSync(args[args.indexOf('--notes-file') + 1], 'utf8');",
          "  if (args.includes('--draft=false')) { if (state.assets.length !== 1 || !state.body.includes('Frozen')) process.exit(2); state.draft = false; if (!state.ignoreLatestWrite) state.latest = state.tag_name; }",
          '  save();',
          "} else if (command === 'release' && sub === 'upload') {",
          '  const path = args[3];',
          "  state.assets.push({ name: basename(path), digest: 'sha256:' + createHash('sha256').update(fs.readFileSync(path)).digest('hex') });",
          '  save();',
          '} else process.exit(3);',
        ].join('\n'),
    );
    chmodSync(gh, 0o755);
    const github = (args, channel = 'all') =>
      execFileSync('bash', ['scripts/release-github.sh', ...args], {
        env: {
          ...process.env,
          PATH: root + delimiter + process.env.PATH,
          MIVARK_TEST_GITHUB: remote,
          GH_REPO: 'demo/mivark',
          CHANNEL: channel,
          SOURCE_SHA: source,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    const invoke = (channel) => github([version, root], channel);
    const requireNew = (candidate) => github(['--require-new', candidate]);
    assert.throws(() => requireNew(version), /already exists.*Replay its original Actions/);
    requireNew('9.8.8');
    assert.throws(() => {
      saveRemote({ ...draft, listFails: true });
      requireNew('9.8.8');
    });
    saveRemote({ ...draft, latest: 'v9.8.6' });
    invoke('github');
    invoke('npm');
    const released = readRemote();
    assert.equal(released.draft, false);
    assert.equal(released.assets.length, 1);
    assert.throws(() => requireNew(version), /already exists.*Replay its original Actions/);
    writeFileSync(remote, JSON.stringify({ ...released, assets: [] }));
    assert.throws(() => invoke('npm'));
    writeFileSync(
      remote,
      JSON.stringify({
        ...released,
        assets: [{ ...released.assets[0], digest: 'sha256:' + '0'.repeat(64) }],
      }),
    );
    assert.throws(() => invoke('github'));
    for (const changed of [
      { latest: 'v9.9.0' },
      { latest: 'network error' },
      { latest: 'auth error' },
      { latest: 'malformed' },
      { listFails: true },
      { stableWhenMissing: true },
    ]) {
      saveRemote({ ...draft, ...changed });
      assert.throws(() => invoke('github'));
      assert.equal(readRemote().draft, true);
    }
    saveRemote(draft);
    invoke('github');
    assert.equal(readRemote().latest, draft.tag_name);
    saveRemote({ ...draft, latest: 'v9.8.6', ignoreLatestWrite: true });
    assert.throws(() => invoke('github'));
    assert.equal(readRemote().latest, 'v9.8.6');
  },
);

test(
  'Cask replay uploads frozen bytes and verifies the public asset before writing',
  {
    skip: process.platform === 'win32',
  },
  (t) => {
    const root = workspace(t);
    const gh = join(root, 'gh');
    const remote = join(root, 'tap.json');
    const template = join(root, 'mivark.rb');
    const filename = releaseFilename(version, 'darwin-arm64', '.zip');
    const url = `https://github.com/demo/mivark/releases/download/v${version}/${filename}`;
    const bytes = 'frozen macOS app';
    const sha = createHash('sha256').update(bytes).digest('hex');
    writeFileSync(join(root, filename), bytes);
    const cask = Buffer.from(
      `cask "mivark" do\n  version "${version}"\n  sha256 "${sha}"\n  url "${url}"\n  name "Historical title"\nend\n`,
    );
    writeFileSync(template, cask);
    writeFileSync(
      gh,
      '#!' +
        process.execPath +
        '\n' +
        [
          "const fs = require('node:fs');",
          'const file = process.env.MIVARK_TEST_TAP;',
          "const state = JSON.parse(fs.readFileSync(file, 'utf8'));",
          'const args = process.argv.slice(2);',
          'const print = (value) => console.log(JSON.stringify(value));',
          "if (args[0] !== 'api') process.exit(2);",
          "if (args[1].includes('/releases/tags/')) {",
          "  if (process.env.GH_TOKEN !== 'test-release-token') process.exit(3);",
          '  print(state.release);',
          '} else {',
          "  if (process.env.GH_TOKEN !== 'test-tap-token') process.exit(4);",
          "  if (args.includes('PUT')) {",
          "    state.saved = JSON.parse(fs.readFileSync(0, 'utf8')).content;",
          '    fs.writeFileSync(file, JSON.stringify(state));',
          '    print({});',
          "  } else if (args[1].endsWith('/contents')) print(state.previous ? [{ path: 'Casks' }] : []);",
          "  else if (args[1].endsWith('/contents/Casks')) print([{ path: 'Casks/mivark.rb', sha: 'test' }]);",
          "  else if (args[1].includes('/git/blobs/')) print({ content: state.previous });",
          '  else print({ content: state.saved });',
          '}',
        ].join('\n'),
    );
    chmodSync(gh, 0o755);
    const state = {
      release: {
        draft: false,
        prerelease: false,
        tag_name: 'v' + version,
        assets: [{ name: filename, browser_download_url: url, digest: 'sha256:' + sha }],
      },
    };
    const writeRemote = (value) => writeFileSync(remote, JSON.stringify(value));
    const script = fileURLToPath(new URL('../../scripts/release-cask.mjs', import.meta.url));
    const publish = () =>
      execFileSync(process.execPath, [script, root, template, '--publish'], {
        cwd: root,
        env: {
          ...process.env,
          PATH: root + delimiter + process.env.PATH,
          VERSION: version,
          GITHUB_REPOSITORY: 'demo/mivark',
          GH_TOKEN: 'test-release-token',
          HOMEBREW_TAP_TOKEN: 'test-tap-token',
          HOMEBREW_TAP_REPOSITORY: 'demo/homebrew-apps',
          MIVARK_TEST_TAP: remote,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    writeRemote(state);
    publish();
    assert.deepEqual(Buffer.from(JSON.parse(readFileSync(remote)).saved, 'base64'), cask);
    const newer = Buffer.from(cask.toString().replace(version, '9.9.0')).toString('base64');
    writeRemote({ ...state, previous: newer });
    assert.throws(publish, /matching or newer version/);
    writeRemote({
      release: {
        ...state.release,
        assets: [{ ...state.release.assets[0], digest: 'sha256:' + '0'.repeat(64) }],
      },
    });
    assert.throws(publish, /public Cask asset differs/);
    writeFileSync(template, cask.toString().replace(url, url + '-different'));
    assert.throws(publish, /Frozen Cask version, URL or SHA-256 differs/);
  },
);
