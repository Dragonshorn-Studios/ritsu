// Signs one installer for the updater. The one place that does: the release
// workflow's "Sign the installer" step and `npm run build:signed` both come
// here, so the two cannot drift apart.
//
//   node scripts/sign-installer.mjs --key-file <updater.key> --version <version> --installer <setup.exe>
//
// The password of the key comes from the environment, as
// TAURI_SIGNING_PRIVATE_KEY_PASSWORD. The signature is written next to the
// installer, and is bound to the version: that is what lets the app refuse a
// manifest that pairs a new version number with an old installer.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { INSTALLER } from './installers.mjs';
import { parseArguments } from './release-manifest.mjs';
import { signerArguments, signerEnvironment } from './signing.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function main(argv) {
  const { 'key-file': keyFile, version, installer } = parseArguments(argv);
  for (const [name, value] of Object.entries({ 'key-file': keyFile, version, installer })) {
    if (!value) {
      console.error(`--${name} is missing.`);
      return 2;
    }
  }
  if (!existsSync(keyFile)) {
    throw new Error(`There is no key at "${keyFile}".`);
  }
  if (!existsSync(installer)) {
    throw new Error(`There is no installer at "${installer}".`);
  }
  // An installer is signed for the version in its name, and for no other.
  if (INSTALLER.exec(basename(installer))?.[1] !== version) {
    throw new Error(`"${installer}" is not an installer of version ${version}, so it cannot be signed for it.`);
  }
  const password = process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD;
  if (!password) {
    throw new Error('The password of the key is missing: set TAURI_SIGNING_PRIVATE_KEY_PASSWORD.');
  }

  // The Tauri command line tool, through the same helper as `npm run build:app`.
  const result = spawnSync(
    process.execPath,
    [
      resolve(root, 'scripts/msvc.mjs'),
      'npm',
      'run',
      'tauri',
      '-w',
      '@ritsu/desktop',
      '--',
      ...signerArguments({ keyPath: keyFile, version, installerPath: installer }),
    ],
    { cwd: root, stdio: 'inherit', env: signerEnvironment(password) },
  );
  if (result.status !== 0) {
    return result.status ?? 1;
  }
  console.log(`The signature is next to the installer: ${installer}.sig`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
