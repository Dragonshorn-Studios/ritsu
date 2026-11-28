/**
 * Builds the extension for every target:
 *
 *   dist/chrome/       for the Chrome Web Store (no `key`)
 *   dist/chrome-dev/   for "Load unpacked" (id pinned by the bundled key)
 *   dist/firefox/      for signing (web-ext sign --source-dir dist/firefox)
 *   dist/zips/         a zip of each
 *
 * The code is the same everywhere, so it is bundled once and then combined
 * with a per-target manifest.
 */
import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { zipSync } from 'fflate';
import { build } from 'vite';

import { TARGETS, buildManifest, chromeExtensionId } from './manifest.mjs';

// Where the release workflow publishes the update manifest for Firefox.
import { REPOSITORY, updatesUrl } from '../../../scripts/extension-updates.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const dist = resolve(root, 'dist');
const bundle = resolve(dist, '_bundle');

/** Every file below `folder`, as paths relative to it with `/` separators. */
async function filesBelow(folder, prefix = '') {
  const found = [];
  for (const entry of await readdir(join(folder, prefix), { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      found.push(...(await filesBelow(folder, path)));
    } else {
      found.push(path);
    }
  }
  return found.sort();
}

const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'));

const pkg = await readJson(resolve(root, 'package.json'));
const ids = await readJson(resolve(root, '../../packages/protocol/ids.json'));
const publicKey = await readFile(resolve(root, 'keys/chrome-dev.pub.key'), 'utf8');

// The id the desktop app allows must be the one Chrome will give this key.
const derivedId = chromeExtensionId(publicKey);
if (derivedId !== ids.chromeDevExtensionId) {
  throw new Error(
    `The bundled public key gives the id ${derivedId}, but packages/protocol/ids.json pins ${ids.chromeDevExtensionId}. ` +
      'Run `npm run gen-dev-key` to bring them back in step.',
  );
}

await rm(dist, { recursive: true, force: true });
const config = { configFile: resolve(root, 'vite.config.ts'), logLevel: 'warn' };
// One entry per build, so that nothing is split into imported chunks: the
// background script runs as a plain script, which cannot import anything.
await build({
  ...config,
  build: { rolldownOptions: { input: { popup: resolve(root, 'popup.html') } } },
});
await build({
  ...config,
  build: {
    emptyOutDir: false,
    rolldownOptions: {
      input: { background: resolve(root, 'src/background/index.ts') },
      output: { entryFileNames: 'background.js', codeSplitting: false },
    },
  },
});

await mkdir(resolve(dist, 'zips'), { recursive: true });
for (const target of TARGETS) {
  const out = resolve(dist, target);
  await cp(bundle, out, { recursive: true });
  const manifest = buildManifest({
    target,
    version: pkg.version,
    description: pkg.description,
    publicKey,
    firefoxId: ids.firefoxExtensionId,
    firefoxUpdateUrl: updatesUrl(REPOSITORY),
  });
  await writeFile(resolve(out, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

  const files = {};
  for (const file of await filesBelow(out)) {
    files[file] = new Uint8Array(await readFile(resolve(out, file)));
  }
  const zipName = `ritsu-${pkg.version}-${target}.zip`;
  await writeFile(resolve(dist, 'zips', zipName), zipSync(files, { level: 9 }));

  const manifestHash = createHash('sha256').update(JSON.stringify(manifest)).digest('hex').slice(0, 8);
  console.log(
    `${target.padEnd(10)} ${Object.keys(files).length} files  manifest ${manifestHash}  ${zipName}`,
  );
}
console.log(`version ${pkg.version}, development id ${derivedId}`);
