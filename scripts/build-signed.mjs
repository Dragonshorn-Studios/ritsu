// Builds the installer and signs it for the updater, with the key from
// .secrets. "Release app" does the same on CI; by hand this is for trying a
// release on your own machine.
//
//   npm run build:signed
//   npm run build:signed -- --debug     anything else is passed on to `tauri build`
//
// Needs .secrets/updater.key and .secrets/updater.key.password, which
// `npm run gen:updater-key` creates. The result is in
// target/release/bundle/nsis: the installer and, next to it, its signature.
//
// Building and signing are two steps on purpose. The build runs a great deal
// of third-party code, which has no business seeing the key; only the Tauri
// signer does, and it gets the key from its file.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import { newestInstaller } from './installers.mjs';
import { signerEnvironment } from './signing.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const key = resolve(root, '.secrets/updater.key');
const password = resolve(root, '.secrets/updater.key.password');

if (!existsSync(key) || !existsSync(password)) {
  console.error('The signing key is missing. Create it with: npm run gen:updater-key');
  process.exit(1);
}

// The Tauri command line tool, through the same helper as `npm run build:app`.
function tauri(args, env = process.env) {
  const result = spawnSync(process.execPath, [resolve(root, 'scripts/msvc.mjs'), 'npm', 'run', 'tauri', '-w', '@ritsu/desktop', '--', ...args], {
    cwd: root,
    stdio: 'inherit',
    env,
  });
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

const extra = process.argv.slice(2);
tauri(['build', '--bundles', 'nsis', ...extra]);

// The installer the build has just written. An earlier build may have left one
// of another version in the same folder, and a `--config` passed to the build
// may have changed the version, so the newest file is what counts; its name
// carries the version the signature is bound to.
const bundles = resolve(root, extra.includes('--debug') ? 'target/debug/bundle/nsis' : 'target/release/bundle/nsis');
const installer = existsSync(bundles) &&
  newestInstaller(readdirSync(bundles).map((name) => ({ name, written: statSync(resolve(bundles, name)).mtimeMs })));
if (!installer) {
  console.error(`No installer was built in ${bundles}.`);
  process.exit(1);
}
const installerPath = resolve(bundles, installer.name);

console.log(`Signing ${installer.name}, bound to version ${installer.version}.`);
// scripts/sign-installer.mjs is the one place that signs: the release
// workflow's "Sign the installer" step comes here too.
const signed = spawnSync(
  process.execPath,
  [resolve(root, 'scripts/sign-installer.mjs'), '--key-file', key, '--version', installer.version, '--installer', installerPath],
  // The password goes to the signer through the environment, not the command line.
  { cwd: root, stdio: 'inherit', env: signerEnvironment(readFileSync(password, 'utf8').trim()) },
);
process.exit(signed.status ?? 1);
