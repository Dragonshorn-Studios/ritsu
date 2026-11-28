// Turns the two pieces of artwork in assets/ into every bitmap the project
// needs. Committed output, so CI never needs to run this.
//
//   assets/icon.png        the detailed drum, for everything shown large:
//                          the app icon's big sizes, store logos, the
//                          128px extension icon
//   assets/icon-small.png  the same face, simplified: what stays legible at
//                          16-48px, i.e. taskbar, title bar and toolbar
//
//   npm run icons
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import sharp from 'sharp';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DETAILED = resolve(root, 'assets/icon.png');
const SIMPLE = resolve(root, 'assets/icon-small.png');
const desktopIcons = resolve(root, 'apps/desktop/src-tauri/icons');

const MASTER = 1024;
// Windows icons keep a little clear space around the artwork.
const ARTWORK_SHARE = 0.9;
/** Sizes below this use the simplified artwork. */
const SIMPLE_UP_TO = 48;

const CLEAR = { r: 0, g: 0, b: 0, alpha: 0 };

/**
 * The artwork, kept in proportion and centered on a transparent square of
 * exactly `size` pixels.
 *
 * One resize and one extend, in a single step each: the image library applies
 * only the last resize of a chain, so rendering large and shrinking later
 * would not work here.
 */
function square(source, size) {
  const artwork = Math.round(size * ARTWORK_SHARE);
  // Splitting the remainder this way keeps the canvas at exactly `size`.
  const before = Math.floor((size - artwork) / 2);
  const after = size - artwork - before;
  return sharp(source)
    .resize(artwork, artwork, { fit: 'contain', background: CLEAR })
    .extend({ top: before, bottom: after, left: before, right: after, background: CLEAR });
}

function sourceFor(size) {
  return size <= SIMPLE_UP_TO ? SIMPLE : DETAILED;
}

/** A PNG of the icon at exactly `size` pixels. */
async function iconPng(size) {
  const png = await square(sourceFor(size), size).png().toBuffer();
  const { width, height } = await sharp(png).metadata();
  if (width !== size || height !== size) {
    throw new Error(`the ${size}px icon came out ${width}x${height}`);
  }
  return png;
}

/** A Windows .ico holding the given sizes, smallest first. */
async function iconIco(sizes) {
  const images = [];
  for (const size of sizes) {
    images.push({ size, png: await iconPng(size) });
  }
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(images.length, 4);

  const directory = Buffer.alloc(16 * images.length);
  let offset = header.length + directory.length;
  images.forEach(({ size, png }, index) => {
    const entry = index * 16;
    directory.writeUInt8(size >= 256 ? 0 : size, entry); // 0 means 256
    directory.writeUInt8(size >= 256 ? 0 : size, entry + 1);
    directory.writeUInt16LE(1, entry + 4); // color planes
    directory.writeUInt16LE(32, entry + 6); // bits per pixel
    directory.writeUInt32LE(png.length, entry + 8);
    directory.writeUInt32LE(offset, entry + 12);
    offset += png.length;
  });
  return Buffer.concat([header, directory, ...images.map((image) => image.png)]);
}

mkdirSync(resolve(root, 'apps/extension/public/icons'), { recursive: true });
mkdirSync(desktopIcons, { recursive: true });

await square(DETAILED, MASTER).png().toFile(resolve(root, 'assets/icon-1024.png'));
console.log('wrote assets/icon-1024.png');

for (const size of [16, 32, 48, 128]) {
  const target = resolve(root, `apps/extension/public/icons/${size}.png`);
  writeFileSync(target, await iconPng(size));
  console.log(`wrote ${target}`);
}

// Everything the desktop needs from one master: pngs, the icns, a first ico.
execFileSync('npx', ['tauri', 'icon', resolve(root, 'assets/icon-1024.png'), '-o', 'src-tauri/icons'], {
  cwd: resolve(root, 'apps/desktop'),
  stdio: ['ignore', 'ignore', 'ignore'],
  shell: true,
});

// ...and then the sizes that are seen small are swapped for the simple face.
// The window shows 32x32.png; the .ico is what Explorer and the taskbar use.
writeFileSync(resolve(desktopIcons, '32x32.png'), await iconPng(32));
writeFileSync(resolve(desktopIcons, 'icon.ico'), await iconIco([16, 24, 32, 48, 64, 128, 256]));
console.log('wrote apps/desktop/src-tauri/icons');
