/**
 * Builds the manifest for one build target. Shared by the build script and
 * the tests, so what ships is what gets checked.
 *
 * The targets differ only in how the browser is told about the background
 * script and the extension's identity:
 *
 * - `chrome`: for the Chrome Web Store. No `key`: the store assigns the id.
 * - `chrome-dev`: for "Load unpacked". The bundled public key pins the id, so
 *   every development copy has the same one and the desktop app can allow it.
 * - `firefox`: signed by Mozilla, which needs the add-on id spelled out. It
 *   also says where Firefox may look for a newer version: Ritsu is handed out
 *   as a signed file and not listed on addons.mozilla.org, and Firefox looks
 *   there on its own only for listed add-ons.
 */
import { createHash } from 'node:crypto';

import { EXTENSION_MANIFEST_TAG, UPDATES_FILE, updatesUrl } from '../../../scripts/extension-updates.mjs';
import { REPOSITORY } from '../../../scripts/repository.mjs';

export const TARGETS = /** @type {const} */ (['chrome', 'chrome-dev', 'firefox']);

/**
 * The extension id Chrome derives from a public key: the first 32 hex digits
 * of the key's SHA-256, with `0`-`f` mapped to `a`-`p`.
 *
 * @param {string} publicKeyBase64 The DER-encoded public key, base64.
 * @returns {string}
 */
export function chromeExtensionId(publicKeyBase64) {
  const digest = createHash('sha256')
    .update(Buffer.from(publicKeyBase64.trim(), 'base64'))
    .digest('hex')
    .slice(0, 32);
  return [...digest].map((digit) => String.fromCharCode(97 + Number.parseInt(digit, 16))).join('');
}

/**
 * @typedef {object} ExtensionManifest
 * @property {3} manifest_version
 * @property {string} name
 * @property {string} description
 * @property {string} version
 * @property {Record<string, string>} icons
 * @property {{ default_popup: string, default_title: string }} action
 * @property {string[]} permissions
 * @property {string[]} host_permissions
 * @property {string} [key]
 * @property {{ service_worker: string } | { scripts: string[] }} [background]
 * @property {{ gecko: { id: string, strict_min_version: string, update_url?: string, data_collection_permissions: { required: string[] } } }} [browser_specific_settings]
 */

/**
 * @param {object} input
 * @param {(typeof TARGETS)[number]} input.target
 * @param {string} input.version
 * @param {string} input.description
 * @param {string} input.publicKey Base64 DER public key, used by `chrome-dev` only.
 * @param {string} input.firefoxId
 * @param {string} [input.firefoxUpdateUrl] Where Firefox finds the update manifest, for `firefox`.
 * @returns {ExtensionManifest}
 */
export function buildManifest({ target, version, description, publicKey, firefoxId, firefoxUpdateUrl }) {
  const base = {
    manifest_version: 3,
    name: 'Ritsu',
    description,
    version,
    icons: {
      16: 'icons/16.png',
      32: 'icons/32.png',
      48: 'icons/48.png',
      128: 'icons/128.png',
    },
    action: { default_popup: 'popup.html', default_title: 'Send to Ritsu' },
    // `storage` is for what the app said about a page last time, kept in the
    // session storage so that opening the popup again is instant.
    permissions: ['nativeMessaging', 'contextMenus', 'storage'],
    // Enough to read the address of the tab the popup opens on, and of the
    // links the context menu is offered for: on YouTube and on SoundCloud.
    // The extension makes no request of its own to either; it only reads the
    // address, and the app does the asking.
    host_permissions: ['*://*.youtube.com/*', '*://youtu.be/*', '*://*.soundcloud.com/*'],
  };

  switch (target) {
    case 'chrome':
      return { ...base, background: { service_worker: 'background.js' } };
    case 'chrome-dev':
      return { ...base, key: publicKey.trim(), background: { service_worker: 'background.js' } };
    case 'firefox':
      return {
        ...base,
        // Firefox runs an event page instead of a service worker.
        background: { scripts: ['background.js'] },
        browser_specific_settings: {
          gecko: {
            id: firefoxId,
            strict_min_version: '140.0',
            // Required by Mozilla for new add-ons: Ritsu collects nothing.
            data_collection_permissions: { required: ['none'] },
            // Only Firefox keeps a copy installed from a file up to date by
            // itself when it is told where to look.
            ...(firefoxUpdateUrl ? { update_url: firefoxUpdateUrl } : {}),
          },
        },
      };
    default:
      throw new Error(`Unknown build target "${target}".`);
  }
}

/**
 * The manifest of one target, from what the build knows. The build goes
 * through this, so that what the tests see here is what ships.
 *
 * @param {(typeof TARGETS)[number]} target
 * @param {{ version: string, description: string, publicKey: string, firefoxId: string }} facts
 * @returns {ExtensionManifest}
 */
export function manifestFor(target, { version, description, publicKey, firefoxId }) {
  return buildManifest({
    target,
    version,
    description,
    publicKey,
    firefoxId,
    // The release workflow publishes the update manifest at this address
    // (scripts/extension-updates.mjs names the release and the file).
    firefoxUpdateUrl: updatesUrl(REPOSITORY),
  });
}
