import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [sourceDir, destination, mode] = process.argv.slice(2);
const { GITHUB_REPOSITORY: repo, HOMEBREW_TAP_REPOSITORY: tap } = process.env;
const repositoryPattern = /^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/i;
if (!repositoryPattern.test(repo ?? '')) throw new Error('Set GITHUB_REPOSITORY to OWNER/REPO.');

const version = execFileSync(process.execPath, ['scripts/release-version.mjs'], {
  encoding: 'utf8',
}).trim();
const template = readFileSync('packaging/homebrew/Casks/mivark.rb', 'utf8');
const checksum = (platform) =>
  createHash('sha256')
    .update(readFileSync(join(sourceDir, `Mivark-${version}-${platform}.zip`)))
    .digest('hex');
const cask = template
  .replace('RELEASE_VERSION', version)
  .replaceAll('RELEASE_REPOSITORY', repo)
  .replace('RELEASE_SHA_ARM64', checksum('darwin-arm64'))
  .replace('RELEASE_SHA_X64', checksum('darwin-x64'));
writeFileSync(destination, cask);

if (mode === '--publish') {
  if (!repositoryPattern.test(tap ?? '') || !/\/homebrew-[a-z0-9][a-z0-9_.-]*$/i.test(tap)) {
    throw new Error('Set HOMEBREW_TAP_REPOSITORY to OWNER/homebrew-NAME.');
  }
  const api = (args, body) =>
    execFileSync('gh', ['api', ...args], {
      encoding: 'utf8',
      input: body === undefined ? undefined : JSON.stringify(body),
    });
  const endpoint = `repos/${tap}/contents/Casks/mivark.rb`;
  const parent = JSON.parse(api([`repos/${tap}/contents`]));
  // A tap with no Casks directory is a valid first release.
  const listing = parent.some(({ path }) => path === 'Casks')
    ? JSON.parse(api([`repos/${tap}/contents/Casks`]))
    : [];
  const current = listing.find(({ path }) => path === 'Casks/mivark.rb');
  const content = Buffer.from(cask).toString('base64');
  if (current) {
    const previous = JSON.parse(api([`repos/${tap}/git/blobs/${current.sha}`]));
    const previousCask = Buffer.from(previous.content, 'base64').toString('utf8');
    if (previousCask === cask) {
      console.log('Homebrew tap already contains the expected cask.');
      process.exit(0);
    }
    const previousVersion = previousCask.match(/^\s*version "(\d+\.\d+\.\d+)"$/m)?.[1];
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
  console.log(`Updated ${tap}/Casks/mivark.rb to ${version}.`);
}
