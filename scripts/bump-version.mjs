// Sets a new version in every file that holds it, so that a release can be
// tagged for it:
//
//   npm run version -- app 0.1.1        the Tauri config, Cargo.toml, Cargo.lock and package.json
//   npm run version -- extension 0.1.1  the extension's package.json
//
// package-lock.json follows in both cases. Each value is replaced where it is
// found exactly once; when a file does not match, nothing is written at all,
// and the file is left for a human to look at.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isVersion } from './semver.mjs';

const PACKAGE_JSON = /("version":\s*")([^"]+)(")/g;
const NPM_LOCK = (workspace, name) =>
  new RegExp(`("${workspace}":\\s*\\{\\s*"name":\\s*"${name}",\\s*"version":\\s*")([^"]+)(")`, 'g');

/** How a release tag names each part: `app-v0.1.1`, `ext-v0.1.1`. */
const TAG_PREFIX = { app: 'app', extension: 'ext' };

/** Each file with a pattern whose second group is the version. */
const APP = [
  ['apps/desktop/src-tauri/tauri.conf.json', PACKAGE_JSON],
  ['apps/desktop/src-tauri/Cargo.toml', /^(version = ")([^"]+)(")/gm],
  ['Cargo.lock', /(name = "ritsu"\r?\nversion = ")([^"]+)(")/g],
  ['apps/desktop/package.json', PACKAGE_JSON],
  ['package-lock.json', NPM_LOCK('apps/desktop', '@ritsu/desktop')],
];

const EXTENSION = [
  ['apps/extension/package.json', PACKAGE_JSON],
  ['package-lock.json', NPM_LOCK('apps/extension', '@ritsu/extension')],
];

/** What comes after the files are committed. */
function nextSteps(tag) {
  return (
    'Next: commit, open a pull request, and once it is merged push the tag:\n' +
    `  git tag ${tag} && git push origin ${tag}`
  );
}

/** Replaces the one version the pattern finds; refuses when it is not exactly one. */
function withVersion(text, pattern, version, file) {
  const matches = [...text.matchAll(pattern)];
  if (matches.length !== 1) {
    throw new Error(
      `${file}: expected to find the version once, found it ${matches.length} times. Nothing was changed.`,
    );
  }
  const [match, before, old, after] = matches[0];
  return { text: text.replace(match, `${before}${version}${after}`), old };
}

/**
 * Sets `version` for the `app` or the `extension` below `root`. Returns what
 * changed, as `{ file, from, to }`. Throws before writing anything when a
 * file does not match.
 */
export function bump(root, part, version) {
  const files = { app: APP, extension: EXTENSION }[part];
  if (!files) {
    throw new Error(`Say what to version: "app" or "extension", not "${part}".`);
  }
  if (!isVersion(version)) {
    throw new Error(
      `"${version}" is not a version such as 0.1.1 or 1.2.0-beta.1. Build metadata after a plus is not accepted: a release tag cannot carry it.`,
    );
  }
  const tag = `${TAG_PREFIX[part]}-v${version}`;

  const changed = files.map(([file, pattern]) => {
    const path = resolve(root, file);
    const { text, old } = withVersion(readFileSync(path, 'utf8'), pattern, version, file);
    return { path, file, text, from: old, to: version };
  });

  const from = new Set(changed.map((change) => change.from));
  if (from.size > 1) {
    const listing = changed.map((change) => `  ${change.file}: ${change.from}`).join('\n');
    throw new Error(`The files disagree about the current version. Nothing was changed:\n${listing}`);
  }
  if (from.has(version)) {
    throw new Error(`${part} is at ${version} already. Nothing was changed.`);
  }

  for (const change of changed) {
    writeFileSync(change.path, change.text);
  }
  return { tag, changed };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [part, version] = process.argv.slice(2);
    const { tag, changed } = bump(process.cwd(), part, version);
    const from = changed[0].from;
    console.log(`${part === 'app' ? 'App' : 'Extension'} version ${from} -> ${version}`);
    for (const { file } of changed) {
      console.log(`  ${file}`);
    }
    console.log(nextSteps(tag));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
