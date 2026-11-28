// Builds the installer signed for the updater, with the key from .secrets.
// "Release app" does the same on CI; by hand this is for trying a release on
// your own machine.
//
//   npm run build:signed
//   npm run build:signed -- --debug     anything else is passed on to `tauri build`
//
// Needs .secrets/updater.key and .secrets/updater.key.password, which
// `npm run gen:updater-key` creates. The result is in
// target/release/bundle/nsis: the installer and, next to it, its signature.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const key = resolve(root, '.secrets/updater.key');
const password = resolve(root, '.secrets/updater.key.password');

if (!existsSync(key) || !existsSync(password)) {
  console.error('The signing key is missing. Create it with: npm run gen:updater-key');
  process.exit(1);
}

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
    'build',
    '--bundles',
    'nsis',
    // Turns on the updater artifacts; an ordinary build leaves them out, so
    // that it needs no key.
    '--config',
    'src-tauri/tauri.release.conf.json',
    // After `npm run build:signed --`, these are the caller's.
    ...process.argv.slice(2),
  ],
  {
    cwd: root,
    stdio: 'inherit',
    env: {
      ...process.env,
      // Read straight into the environment: neither value is logged.
      TAURI_SIGNING_PRIVATE_KEY: readFileSync(key, 'utf8').trim(),
      TAURI_SIGNING_PRIVATE_KEY_PASSWORD: readFileSync(password, 'utf8').trim(),
    },
  },
);
process.exit(result.status ?? 1);
