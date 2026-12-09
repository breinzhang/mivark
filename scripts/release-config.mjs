import { createHash } from 'node:crypto';
import { appendFileSync, writeFileSync } from 'node:fs';
import { decodePublicKey } from './release-signature.mjs';
import { buildMatrix, validateBuildTarget } from './release-targets.mjs';

// SHA-256 of the 42-byte Minisign public key embedded in the public v0.1.10 arm64 App.
// See tests/native/npm-updater-results.md for the public artifact and extraction.
export const productionUpdaterFingerprint =
  'ff3de4c540c622bec9e9c1aa7e589d892af45e117f87bde6b14dabece58c1205';
// Preview must also reject the same Ed25519 key with a different Minisign key ID.
const productionEd25519Fingerprint =
  '9dd56f2b44bf1206c58fc32ac0a5a653ad4724c9c6dc7cba51de3188de0f67e3';

export const production = {
  scope: '@breinzhang',
  appIdentifier: 'io.github.breinzhang.mivark',
  productName: 'Mivark',
  // The public v0.1.10 NSIS installer writes Software\\github\\Mivark.
  publisher: 'github',
  repo: 'breinzhang/mivark',
  registry: 'https://registry.npmmirror.com/',
};

function httpsRegistry(raw) {
  const url = new URL(raw);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.href.includes('?') ||
    url.href.includes('#')
  ) {
    throw new Error('Set an HTTPS registry without credentials, query or fragment.');
  }
  return url.href.replace(/\/*$/, '/');
}

export function releaseConfig(env = process.env) {
  if (env.RELEASE_PROFILE === 'production') {
    if (
      env.NPM_SCOPE !== production.scope ||
      env.APP_IDENTIFIER !== production.appIdentifier ||
      env.GITHUB_REPOSITORY?.toLowerCase() !== production.repo
    ) {
      throw new Error(
        'Production scope, identifier or repository differs from the public release.',
      );
    }
    return production;
  }
  if (env.RELEASE_PROFILE !== 'preview')
    throw new Error('Select production or preview release profile.');
  const { PREVIEW_NPM_SCOPE: scope, PREVIEW_GITHUB_REPOSITORY: repo } = env;
  if (
    !/^@[a-z0-9][a-z0-9_-]*$/.test(scope ?? '') ||
    scope === production.scope ||
    !/^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/i.test(repo ?? '') ||
    repo.toLowerCase() === production.repo
  ) {
    throw new Error('Configure a dedicated preview npm scope and GitHub repository.');
  }
  return {
    scope,
    appIdentifier: `${production.appIdentifier}.preview`,
    productName: 'Mivark Preview',
    publisher: 'Mivark Preview',
    repo,
    registry: httpsRegistry(env.PREVIEW_NPM_REGISTRY),
  };
}

export function buildIdentity(env = process.env) {
  return {
    scope: env.EFFECTIVE_NPM_SCOPE,
    appIdentifier: env.EFFECTIVE_APP_IDENTIFIER,
    productName: env.EFFECTIVE_PRODUCT_NAME,
    publisher: env.EFFECTIVE_PUBLISHER,
    repo: env.EFFECTIVE_GITHUB_REPOSITORY,
    registry: env.MIVARK_UPDATE_REGISTRY,
  };
}

export function keyHash(pubkey) {
  if (!pubkey?.trim()) throw new Error('Set the updater public key for this release profile.');
  return createHash('sha256').update(Buffer.from(pubkey.trim(), 'base64')).digest('hex');
}

export function verifyUpdaterKey(profile, pubkey) {
  if (profile !== 'production' && profile !== 'preview')
    throw new Error('Select production or preview release profile.');
  const key = decodePublicKey(pubkey);
  if (
    profile === 'production' &&
    createHash('sha256').update(key).digest('hex') !== productionUpdaterFingerprint
  )
    throw new Error('The updater key differs from the public production key.');
  if (
    profile === 'preview' &&
    createHash('sha256').update(key.subarray(10)).digest('hex') === productionEd25519Fingerprint
  )
    throw new Error('Preview must use its own updater key.');
}

export function verifyBuildIdentity(build, identity, pubkey, profile) {
  if (
    !['preview', 'production'].includes(profile) ||
    build.profile !== profile ||
    Object.keys(identity).some(
      (key) => !identity[key] || build.identity?.[key] !== identity[key],
    ) ||
    build.keyHash !== keyHash(pubkey)
  )
    throw new Error('Build identity or updater public key does not match the release plan.');
  if (
    profile === 'production' &&
    Object.keys(production).some((key) => identity[key] !== production[key])
  ) {
    throw new Error('Production release contains a different identity or update source.');
  }
  verifyUpdaterKey(profile, pubkey);
}

export function tauriConfig(identity, pubkey, profile, platform) {
  verifyUpdaterKey(profile, pubkey);
  const bundle = { publisher: identity.publisher, createUpdaterArtifacts: true };
  if (profile === 'preview' && platform === 'win32-x64') bundle.fileAssociations = [];
  return {
    identifier: identity.appIdentifier,
    productName: identity.productName,
    bundle,
    plugins: {
      updater: {
        endpoints: [`https://github.com/${identity.repo}/releases/latest/download/latest.json`],
        pubkey: pubkey.trim(),
        windows: { installMode: 'passive' },
      },
    },
  };
}

const [mode, output] = process.argv.slice(2);
if (process.argv[1]?.endsWith('release-config.mjs')) {
  const env = process.env;
  switch (mode) {
    case 'plan': {
      const { scope, appIdentifier, productName, publisher, repo, registry } = releaseConfig();
      appendFileSync(
        env.GITHUB_OUTPUT,
        Object.entries({
          effective_npm_scope: scope,
          effective_app_identifier: appIdentifier,
          effective_product_name: productName,
          effective_publisher: publisher,
          effective_github_repository: repo,
          effective_registry: registry,
          matrix: JSON.stringify(buildMatrix()),
        })
          .map(([key, value]) => `${key}=${value}\n`)
          .join(''),
      );
      break;
    }
    case 'build': {
      validateBuildTarget(env.PLATFORM, env.TARGET);
      const identity = buildIdentity();
      if (!env.TAURI_SIGNING_PRIVATE_KEY?.trim())
        throw new Error('Set the private signing key for this release profile.');
      writeFileSync(
        output,
        JSON.stringify(
          tauriConfig(identity, env.TAURI_UPDATER_PUBKEY, env.RELEASE_PROFILE, env.PLATFORM),
        ),
      );
      break;
    }
    case 'record':
      verifyUpdaterKey(env.RELEASE_PROFILE, env.TAURI_UPDATER_PUBKEY);
      writeFileSync(
        output,
        JSON.stringify({
          profile: env.RELEASE_PROFILE,
          identity: buildIdentity(),
          keyHash: keyHash(env.TAURI_UPDATER_PUBKEY),
          target: env.TARGET,
          version: env.VERSION,
          sourceSha: env.GITHUB_SHA,
        }),
      );
      break;
    default:
      throw new Error('Usage: node scripts/release-config.mjs plan|build|record [output]');
  }
}
