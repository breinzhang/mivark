import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { releaseFilename } from './release-targets.mjs';

const [sourceDir, destination, mode] = process.argv.slice(2);
const { GITHUB_REPOSITORY: repo, HOMEBREW_TAP_REPOSITORY: tap } = process.env;
const repositoryPattern = /^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/i;
if (!repositoryPattern.test(repo ?? '')) throw new Error('Set GITHUB_REPOSITORY to OWNER/REPO.');

const { VERSION: version, EFFECTIVE_PRODUCT_NAME: productName = 'Mivark' } = process.env;
if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) throw new Error('Set VERSION for the distribution.');
const filename = releaseFilename(version, 'darwin-arm64', '.zip');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const checksum = sha256(readFileSync(join(sourceDir, filename)));
if (mode !== '--publish') {
  const cask = readFileSync('packaging/homebrew/Casks/mivark.rb', 'utf8')
    .replace('RELEASE_VERSION', version)
    .replaceAll('RELEASE_REPOSITORY', repo)
    .replace('RELEASE_SHA_ARM64', checksum)
    .replace('RELEASE_PRODUCT_NAME', productName);
  writeFileSync(destination, cask);
} else {
  const cask = readFileSync(destination);
  const field = (name) => {
    const lines = [...cask.toString('utf8').matchAll(new RegExp(`^\\s*${name}\\s+(.+)$`, 'gm'))];
    return lines.length === 1 ? lines[0][1].trim().match(/^"([^"]+)"$/)?.[1] : undefined;
  };
  const url = `https://github.com/${repo}/releases/download/v${version}/${filename}`;
  if (
    field('version') !== version ||
    field('sha256') !== checksum ||
    field('url')?.replaceAll('#{version}', version) !== url
  ) {
    throw new Error('Frozen Cask version, URL or SHA-256 differs from the distribution.');
  }

  const release = JSON.parse(
    execFileSync('gh', ['api', `repos/${repo}/releases/tags/v${version}`], { encoding: 'utf8' }),
  );
  const assets = release.assets?.filter((asset) => asset.name === filename);
  const asset = assets?.[0];
  if (
    release.draft !== false ||
    release.prerelease !== false ||
    release.tag_name !== `v${version}` ||
    assets?.length !== 1 ||
    asset.browser_download_url !== url
  ) {
    throw new Error('The frozen Cask does not point to a public release asset.');
  }
  const digest =
    asset.digest ??
    'sha256:' +
      sha256(
        execFileSync(
          'gh',
          [
            'release',
            'download',
            `v${version}`,
            '--repo',
            repo,
            '--pattern',
            filename,
            '--output',
            '-',
          ],
          {
            maxBuffer: 256 * 1024 * 1024,
          },
        ),
      );
  if (digest !== 'sha256:' + checksum)
    throw new Error('The public Cask asset differs from the frozen distribution.');

  if (!repositoryPattern.test(tap ?? '') || !/\/homebrew-[a-z0-9][a-z0-9_.-]*$/i.test(tap)) {
    throw new Error('Set HOMEBREW_TAP_REPOSITORY to OWNER/homebrew-NAME.');
  }
  if (!process.env.HOMEBREW_TAP_TOKEN) throw new Error('Set HOMEBREW_TAP_TOKEN.');
  const api = (args, body) =>
    execFileSync('gh', ['api', ...args], {
      encoding: 'utf8',
      env: { ...process.env, GH_TOKEN: process.env.HOMEBREW_TAP_TOKEN },
      input: body === undefined ? undefined : JSON.stringify(body),
    });
  const endpoint = `repos/${tap}/contents/Casks/mivark.rb`;
  const parent = JSON.parse(api([`repos/${tap}/contents`]));
  // A tap with no Casks directory is a valid first release.
  const listing = parent.some(({ path }) => path === 'Casks')
    ? JSON.parse(api([`repos/${tap}/contents/Casks`]))
    : [];
  const current = listing.find(({ path }) => path === 'Casks/mivark.rb');
  const content = cask.toString('base64');
  if (current) {
    const previous = JSON.parse(api([`repos/${tap}/git/blobs/${current.sha}`]));
    const previousCask = Buffer.from(previous.content, 'base64');
    if (previousCask.equals(cask)) {
      console.log('Homebrew tap already contains the expected cask.');
      process.exit(0);
    }
    const previousVersion = previousCask
      .toString('utf8')
      .match(/^\s*version "(\d+\.\d+\.\d+)"$/m)?.[1];
    const currentParts = version.split('.').map(Number);
    const difference = previousVersion
      ?.split('.')
      .map((part, index) => Number(part) - currentParts[index])
      .find(Boolean);
    if (!(difference < 0))
      throw new Error(
        'The tap already contains a matching or newer version, or an unrecognized cask.',
      );
  }
  api(['--method', 'PUT', endpoint, '--input', '-'], {
    message: `Release Mivark ${version}`,
    content,
    sha: current?.sha,
  });
  const saved = JSON.parse(api([endpoint]));
  if (!Buffer.from(saved.content, 'base64').equals(cask)) {
    throw new Error('Homebrew tap did not return the frozen Cask.');
  }
  console.log(`Updated ${tap}/Casks/mivark.rb to ${version}.`);
}
