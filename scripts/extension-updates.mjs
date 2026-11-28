// Writes and checks the manifest through which Firefox keeps the extension
// up to date. "Release extension" uses it.
//
//   node scripts/extension-updates.mjs write --xpi <signed.xpi> --tag ext-v0.1.1 --repo Dragonshorn-Studios/ritsu --out updates.json
//   node scripts/extension-updates.mjs compare --published <updates.json> --candidate <updates.json>
//   node scripts/extension-updates.mjs tag
//
// Firefox looks on addons.mozilla.org for newer versions on its own only for
// listed add-ons. One that is signed but handed out as a file, as Ritsu's is,
// is kept up to date only through an update manifest at the address in the
// add-on's own browser_specific_settings.gecko.update_url; the extension's
// build puts `updatesUrl` there. The manifest gets two homes: the release of
// the tag, and the release of the fixed tag `EXTENSION_MANIFEST_TAG`, which is
// that address. `tag` prints it, so that it is written down once.
//
// `compare` says with its exit code whether the candidate may replace the
// published manifest, the same way the app's does: 0 when it is as new or
// newer, 3 when it is older.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { OLDER, mayReplace, parseArguments, releaseUrl } from './release-manifest.mjs';
import { compareVersions, isVersion, versionOfTag } from './semver.mjs';

/** The tag whose release always holds the newest update manifest. */
export const EXTENSION_MANIFEST_TAG = 'ext-latest';

/** The repository the extension is released from; its releases are where Firefox fetches updates. */
export const REPOSITORY = 'Dragonshorn-Studios/ritsu';

/** What the file is called, at both of its homes. */
export const UPDATES_FILE = 'updates.json';

/** The address Firefox reads the manifest at. */
export function updatesUrl(repo) {
  return releaseUrl(repo, EXTENSION_MANIFEST_TAG, UPDATES_FILE);
}

/** The id of the add-on, by which Firefox knows it everywhere. */
export function addOnId(root) {
  return JSON.parse(readFileSync(resolve(root, 'packages/protocol/ids.json'), 'utf8')).firefoxExtensionId;
}

/**
 * The manifest: one entry, for the version that was just signed. Firefox
 * takes the first entry whose version is newer than the one installed.
 */
export function buildUpdates({ id, version, xpiUrl, infoUrl }) {
  return {
    addons: {
      [id]: {
        updates: [{ version, update_link: xpiUrl, update_info_url: infoUrl }],
      },
    },
  };
}

/** Writes the update manifest for one signed `.xpi`, and returns it. */
export function writeUpdates({ xpi, tag, repo, out, id = addOnId(process.cwd()) }) {
  const version = versionOfTag('extension', tag);
  const fileName = basename(xpi);
  if (!fileName.includes(version)) {
    throw new Error(`The file is called "${fileName}", which does not carry version ${version}.`);
  }
  const manifest = buildUpdates({
    id,
    version,
    xpiUrl: releaseUrl(repo, tag, fileName),
    infoUrl: `https://github.com/${repo}/releases/tag/${tag}`,
  });
  mkdirSync(dirname(resolve(out)), { recursive: true });
  writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/** The newest version a manifest names, over all its add-ons and entries. */
export function newestVersion(manifest) {
  const versions = Object.values(manifest?.addons ?? {}).flatMap((addOn) =>
    (addOn?.updates ?? []).map((update) => update?.version),
  );
  if (versions.length === 0 || !versions.every(isVersion)) {
    throw new Error('The manifest names no version, or not a proper one.');
  }
  return versions.reduce((newest, version) => (compareVersions(version, newest) > 0 ? version : newest));
}

function readManifest(path, what) {
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Error(`Could not read the ${what} manifest "${path}".`);
  }
  try {
    return newestVersion(manifest);
  } catch (error) {
    throw new Error(`The ${what} manifest "${path}" is not one Firefox could use: ${error.message}`);
  }
}

function main(argv) {
  const [verb, ...rest] = argv;
  if (verb === 'tag') {
    console.log(EXTENSION_MANIFEST_TAG);
    return 0;
  }
  if (verb === 'compare') {
    const { published, candidate } = parseArguments(rest);
    const before = readManifest(published, 'published');
    const after = readManifest(candidate, 'new');
    if (!mayReplace({ version: before }, { version: after })) {
      console.error(`Version ${after} is older than the published ${before}. The shared manifest stays.`);
      return OLDER;
    }
    console.log(
      before === after
        ? `Version ${after} is the one published already; the manifest is replaced.`
        : `Version ${after} replaces the published ${before}.`,
    );
    return 0;
  }
  if (verb === 'write') {
    const { xpi, tag, repo, out } = parseArguments(rest);
    for (const [name, value] of Object.entries({ xpi, tag, repo, out })) {
      if (!value) {
        console.error(`--${name} is missing.`);
        return 2;
      }
    }
    const manifest = writeUpdates({ xpi, tag, repo, out });
    const update = manifest.addons[Object.keys(manifest.addons)[0]].updates[0];
    console.log(`Wrote ${out}: version ${update.version} at ${update.update_link}`);
    return 0;
  }
  console.error(
    'usage:\n' +
      '  extension-updates.mjs write --xpi <signed.xpi> --tag ext-v0.1.1 --repo <owner/name> --out <updates.json>\n' +
      '  extension-updates.mjs compare --published <updates.json> --candidate <updates.json>\n' +
      '  extension-updates.mjs tag',
  );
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
