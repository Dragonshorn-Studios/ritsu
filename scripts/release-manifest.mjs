// Writes and checks the manifest the updater downloads: which version is the
// newest, and where the installer for it is. "Release app" uses it.
//
//   node scripts/release-manifest.mjs write --installer <setup.exe> --tag app-v0.1.1 --repo Dragonshorn-Studios/ritsu --out latest.json
//   node scripts/release-manifest.mjs compare --published <latest.json> --candidate <latest.json>
//   node scripts/release-manifest.mjs tag
//
// `write` needs the installer's signature (.sig) next to it. `compare` says
// with its exit code whether the candidate may replace the published manifest:
// 0 when it is as new or newer, 3 when it is older, so that an older release,
// run again, never turns the shared manifest back. `tag` prints the tag of the
// release that holds the shared manifest; the workflow takes it from here, so
// that it is written down once.
//
// Installed copies of Ritsu read the manifest at a fixed address, the
// latest.json of that release. A fixed address keeps the updater working
// whatever else is released in between, such as a version of the extension.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { compareVersions, isVersion } from './semver.mjs';

/** The tag whose release always holds the newest manifest. */
export const MANIFEST_TAG = 'app-latest';

/** The entry installed apps look for: Windows on a 64-bit Intel or AMD chip. */
const WINDOWS_X64 = 'windows-x86_64';

/** The exit code of `compare` for a candidate that must not replace the published manifest. */
export const OLDER = 3;

const USAGE =
  'usage:\n' +
  '  release-manifest.mjs write --installer <setup.exe> --tag app-v0.1.1 --repo <owner/name> --out <latest.json>\n' +
  '  release-manifest.mjs compare --published <latest.json> --candidate <latest.json>\n' +
  '  release-manifest.mjs tag';

/** `app-v0.1.1` becomes `0.1.1`. Anything that is not the tag of an app release is refused. */
export function versionOfTag(tag) {
  const version = typeof tag === 'string' && tag.startsWith('app-v') ? tag.slice('app-v'.length) : '';
  if (!isVersion(version)) {
    throw new Error(`"${tag}" is not the tag of an app release, such as app-v0.1.1.`);
  }
  return version;
}

/** `['--a', 'x', '--b', 'y']` becomes `{ a: 'x', b: 'y' }`. */
export function parseArguments(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index];
    const value = argv[index + 1];
    if (!name?.startsWith('--') || value === undefined || value.startsWith('--')) {
      throw new Error(`Expected "--name value", got "${argv.slice(index).join(' ')}".`);
    }
    options[name.slice(2)] = value;
  }
  return options;
}

export function releaseUrl(repo, tag, fileName) {
  return `https://github.com/${repo}/releases/download/${tag}/${encodeURIComponent(fileName)}`;
}

export function buildManifest({ version, tag, repo, installer, signature, publishedAt = new Date() }) {
  return {
    version,
    notes: `Ritsu ${version}. Release notes: https://github.com/${repo}/releases/tag/${tag}`,
    pub_date: publishedAt.toISOString(),
    platforms: {
      [WINDOWS_X64]: {
        signature,
        url: releaseUrl(repo, tag, basename(installer)),
      },
    },
  };
}

/** Writes the manifest for one built and signed installer, and returns it. */
export function writeManifest({ installer, tag, repo, out }) {
  const version = versionOfTag(tag);
  const fileName = basename(installer);
  if (!fileName.includes(version)) {
    throw new Error(`The installer is called "${fileName}", which does not carry version ${version}.`);
  }
  let signature;
  try {
    signature = readFileSync(`${installer}.sig`, 'utf8').trim();
  } catch {
    throw new Error(`"${installer}.sig" is missing. The installer has to be signed first.`);
  }
  const manifest = buildManifest({ version, tag, repo, installer, signature });
  mkdirSync(dirname(resolve(out)), { recursive: true });
  writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/** Whether a manifest may replace the published one: not when it is older. */
export function mayReplace(published, candidate) {
  return compareVersions(candidate.version, published.version) >= 0;
}

function readManifest(path, what) {
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Error(`Could not read the ${what} manifest "${path}".`);
  }
  if (!isVersion(manifest?.version)) {
    throw new Error(`The ${what} manifest "${path}" does not name a version.`);
  }
  return manifest;
}

function main(argv) {
  const [verb, ...rest] = argv;
  if (verb === 'tag') {
    console.log(MANIFEST_TAG);
    return 0;
  }
  if (verb === 'compare') {
    const { published, candidate } = parseArguments(rest);
    const before = readManifest(published, 'published');
    const after = readManifest(candidate, 'new');
    if (!mayReplace(before, after)) {
      console.error(`Version ${after.version} is older than the published ${before.version}. The shared manifest stays.`);
      return OLDER;
    }
    console.log(
      before.version === after.version
        ? `Version ${after.version} is the one published already; the manifest is replaced.`
        : `Version ${after.version} replaces the published ${before.version}.`,
    );
    return 0;
  }
  if (verb === 'write') {
    const { installer, tag, repo, out } = parseArguments(rest);
    for (const [name, value] of Object.entries({ installer, tag, repo, out })) {
      if (!value) {
        console.error(`--${name} is missing.`);
        return 2;
      }
    }
    const manifest = writeManifest({ installer, tag, repo, out });
    console.log(`Wrote ${out}: Ritsu ${manifest.version} for ${Object.keys(manifest.platforms).join(', ')}`);
    return 0;
  }
  console.error(USAGE);
  return 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
