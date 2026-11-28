// Writes the manifest the updater downloads: which version is the newest, and
// where the installer for it is. "Release app" does this after building.
//
//   node scripts/release-manifest.mjs --installer target/release/bundle/nsis/Ritsu_0.1.1_x64-setup.exe \
//     --tag app-v0.1.1 --repo Dragonshorn-Studios/ritsu --out target/release/latest.json
//
// The installer must have been built with the signing key, so that its
// signature (.sig) sits next to it. The manifest gets two homes: the release
// of the tag, and the release of the fixed tag `app-latest`, which is the
// address installed apps read. A fixed tag keeps the updater working whatever
// else is released in between, such as a version of the extension.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The tag whose release always holds the newest manifest. */
export const MANIFEST_TAG = 'app-latest';

/** The entry installed apps look for: Windows on a 64-bit Intel or AMD chip. */
const WINDOWS_X64 = 'windows-x86_64';

export function releaseUrl(repo, tag, fileName) {
  return `https://github.com/${repo}/releases/download/${tag}/${encodeURIComponent(fileName)}`;
}

/** `app-v0.1.1` becomes `0.1.1`. Anything that is not a tag of an app release is refused. */
export function versionOfTag(tag) {
  const match = /^app-v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(tag ?? '');
  if (!match) {
    throw new Error(`"${tag}" is not the tag of an app release, such as app-v0.1.1.`);
  }
  return match[1];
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

/** Writes the manifest for one built installer, and returns it. */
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
    throw new Error(
      `"${installer}.sig" is missing. The installer has to be built with the signing key (npm run build:signed).`,
    );
  }
  const manifest = buildManifest({ version, tag, repo, installer, signature });
  mkdirSync(dirname(resolve(out)), { recursive: true });
  writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { installer, tag, repo, out } = parseArguments(process.argv.slice(2));
    for (const [name, value] of Object.entries({ installer, tag, repo, out })) {
      if (!value) {
        console.error(`--${name} is missing.`);
        process.exit(2);
      }
    }
    const manifest = writeManifest({ installer, tag, repo, out });
    console.log(`Wrote ${out}: Ritsu ${manifest.version} for ${Object.keys(manifest.platforms).join(', ')}`);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
