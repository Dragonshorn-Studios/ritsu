// Creates the key pair that signs Ritsu's updates.
//
// The updater accepts an update only if the public key in the Tauri config
// verifies its signature, so this key is what makes an installed app trust a
// new release. Losing the private key means every install has to be updated by
// hand once, with a new pair: keep a backup of both files in .secrets.
//
//   npm run gen:updater-key              create the pair, if it does not exist
//   npm run gen:updater-key -- --upload  and store it as repository secrets for CI
//
// The private key and its password are only ever written to .secrets and, with
// --upload, sent to GitHub. Neither is printed.
import { randomBytes } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const secretsDir = resolve(root, '.secrets');
const keyPath = resolve(secretsDir, 'updater.key');
const passwordPath = resolve(secretsDir, 'updater.key.password');
const cliPath = resolve(root, 'node_modules/@tauri-apps/cli/tauri.js');

if (existsSync(keyPath)) {
  console.error(`${keyPath} exists already; nothing to do.`);
  console.error('A new key is only ever made on purpose: installs that trust the old one could no longer update.');
  process.exit(1);
}
if (!existsSync(cliPath)) {
  console.error('The Tauri command line tool is not installed; run npm install first.');
  process.exit(1);
}

mkdirSync(secretsDir, { recursive: true });
const password = randomBytes(24).toString('base64url');
writeFileSync(passwordPath, `${password}\n`, { mode: 0o600 });

// The password goes on the command line here, and only here. The generator
// has no environment variable for it and, without --ci, waits on the console
// rather than reading standard input (both tried). That is for the second the
// generation takes, on the machine where the password lies in a file next to
// the key anyway. Signing, which runs on CI too, takes it from the
// environment (scripts/signing.mjs).
const generated = spawnSync(
  process.execPath,
  [cliPath, 'signer', 'generate', '--write-keys', keyPath, '--password', password, '--ci'],
  // Standard output is dropped: the public key is read from its file instead.
  { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] },
);
if (generated.status !== 0) {
  throw new Error('The Tauri signer did not create the key.');
}

const publicKeyFile = [`${keyPath}.pub`, `${keyPath}.pub.key`].find(existsSync);
if (!publicKeyFile || !existsSync(keyPath)) {
  throw new Error(`The signer left no key pair behind; it wrote: ${readdirSync(secretsDir).join(', ')}`);
}
const publicKey = readFileSync(publicKeyFile, 'utf8').trim();
// For the owner's eyes only. The mode of writeFileSync counts when a file is
// made, and the signer made this one; so it is set here.
chmodSync(keyPath, 0o600);

console.log(`Created ${keyPath} and ${passwordPath}. Keep both out of git, and back them up.`);

if (process.argv.includes('--upload')) {
  const remote = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: root, encoding: 'utf8' }).trim();
  const repo = remote.match(/[:/]([^/:]+\/[^/]+?)(?:\.git)?$/)?.[1];
  if (!repo) {
    throw new Error(`Could not tell which repository "${remote}" is.`);
  }
  const secrets = [
    ['TAURI_SIGNING_PRIVATE_KEY', readFileSync(keyPath, 'utf8').trim()],
    ['TAURI_SIGNING_PRIVATE_KEY_PASSWORD', password],
  ];
  for (const [name, value] of secrets) {
    execFileSync('gh', ['secret', 'set', name, '--repo', repo], {
      cwd: root,
      input: value,
      stdio: ['pipe', 'ignore', 'inherit'],
    });
  }
  console.log(`Stored as repository secrets of ${repo}: ${secrets.map(([name]) => name).join(', ')}.`);
}

console.log('\nThe public key, for plugins.updater.pubkey in apps/desktop/src-tauri/tauri.conf.json:');
console.log(publicKey);
