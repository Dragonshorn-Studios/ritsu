// Pins the Chrome development extension id with an RSA key pair.
//
// Chrome derives an extension id from the public key in the manifest's `key`
// field, so keeping that key in the repo gives every "load unpacked" install
// the same id, which the desktop app then lets through native messaging.
// The private key is only needed to pack a .crx for self-hosting. It stays in
// the git-ignored .secrets folder and is created here if it is missing.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const privatePath = resolve(root, '.secrets/chrome-dev.pem');
const publicPath = resolve(root, 'apps/extension/keys/chrome-dev.pub.key');
const idsPath = resolve(root, 'packages/protocol/ids.json');

mkdirSync(dirname(privatePath), { recursive: true });

let privatePem;
if (existsSync(privatePath)) {
  privatePem = readFileSync(privatePath, 'utf8');
  console.log(`Reusing private key ${privatePath}`);
} else {
  ({ privateKey: privatePem } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  }));
  writeFileSync(privatePath, privatePem, { mode: 0o600 });
  console.log(`Created private key ${privatePath} (keep it out of git)`);
}

const publicKey = createPublicKey(createPrivateKey(privatePem));
const publicDer = publicKey.export({ type: 'spki', format: 'der' });

// Chrome takes the first 32 hex digits of SHA-256(DER) and maps 0-f to a-p.
const id = createHash('sha256')
  .update(publicDer)
  .digest('hex')
  .slice(0, 32)
  .replace(/[0-9a-f]/g, (digit) => String.fromCharCode(97 + Number.parseInt(digit, 16)));

mkdirSync(dirname(publicPath), { recursive: true });
writeFileSync(publicPath, publicDer.toString('base64') + '\n');

const ids = JSON.parse(readFileSync(idsPath, 'utf8'));
ids.chromeDevExtensionId = id;
writeFileSync(idsPath, JSON.stringify(ids, null, 2) + '\n');

console.log(`Chrome development extension id: ${id}`);
