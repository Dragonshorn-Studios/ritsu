import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

// Plain JavaScript with JSDoc types; the editor and `tsc` read those.
import { TARGETS, buildManifest, chromeExtensionId, manifestFor } from '../scripts/manifest.mjs';
import { EXTENSION_MANIFEST_TAG, UPDATES_FILE } from '../../../scripts/extension-updates.mjs';
import { REPOSITORY } from '../../../scripts/repository.mjs';
import { LINK_MATCH_PATTERNS } from '../src/shared/links';

const here = (path: string) => fileURLToPath(new URL(`../${path}`, import.meta.url));
const json = (path: string) => JSON.parse(readFileSync(here(path), 'utf8'));

const publicKey = readFileSync(here('keys/chrome-dev.pub.key'), 'utf8');
const pkg = json('package.json');
const ids = json('../../packages/protocol/ids.json');

/** What the build knows when it makes a manifest. */
const facts = { version: pkg.version, description: pkg.description, publicKey, firefoxId: ids.firefoxExtensionId };

const build = (target: (typeof TARGETS)[number], firefoxUpdateUrl?: string) =>
  buildManifest({ target, ...facts, firefoxUpdateUrl });

describe('chromeExtensionId', () => {
  it('matches the id pinned for the development builds', () => {
    const id = chromeExtensionId(publicKey);
    expect(id).toMatch(/^[a-p]{32}$/);
    expect(id).toBe(ids.chromeDevExtensionId);
  });
});

describe('buildManifest', () => {
  it('starts from the same base everywhere', () => {
    for (const target of TARGETS) {
      const manifest = build(target);
      expect(manifest.manifest_version).toBe(3);
      expect(manifest.name).toBe('Ritsu');
      expect(manifest.version).toBe(pkg.version);
      expect(manifest.action.default_popup).toBe('popup.html');
      expect(manifest.permissions).toEqual(['nativeMessaging', 'contextMenus', 'storage']);
      // YouTube's and SoundCloud's addresses, and nothing more: the extension
      // makes no request of its own. The context menu is offered on exactly
      // those links.
      expect(manifest.host_permissions).toEqual(['*://*.youtube.com/*', '*://youtu.be/*', '*://*.soundcloud.com/*']);
      expect(manifest.host_permissions).toEqual(LINK_MATCH_PATTERNS);
      expect(pkg.description).toBe('Ritsu browser extension: sends YouTube and SoundCloud tracks to the Ritsu desktop app');
      for (const size of [16, 32, 48, 128]) {
        expect(manifest.icons[size]).toBe(`icons/${size}.png`);
      }
    }
  });

  it('leaves the identity to the Chrome Web Store', () => {
    const manifest = build('chrome');
    expect(manifest.key).toBeUndefined();
    expect(manifest.browser_specific_settings).toBeUndefined();
    expect(manifest.background).toEqual({ service_worker: 'background.js' });
  });

  it('pins the id for unpacked development copies', () => {
    const manifest = build('chrome-dev');
    expect(manifest.key).toBe(publicKey.trim());
    expect(manifest.background).toEqual({ service_worker: 'background.js' });
    expect(manifest.browser_specific_settings).toBeUndefined();
  });

  it('names the add-on for Firefox and uses an event page', () => {
    const manifest = build('firefox');
    const gecko = manifest.browser_specific_settings?.gecko;
    expect(gecko?.id).toBe(ids.firefoxExtensionId);
    expect(gecko?.data_collection_permissions).toEqual({ required: ['none'] });
    expect(Number.parseInt(String(gecko?.strict_min_version), 10)).toBeGreaterThanOrEqual(140);
    expect(manifest.background).toEqual({ scripts: ['background.js'] });
    expect(manifest.key).toBeUndefined();
  });

  it('tells Firefox, in what the build ships, where a copy installed from the signed file finds updates', () => {
    // `manifestFor` is what the build goes through. Without the address,
    // Firefox would look on addons.mozilla.org, where Ritsu is not listed,
    // and never find a newer version.
    const gecko = manifestFor('firefox', facts).browser_specific_settings?.gecko;
    expect(gecko?.update_url).toBe(
      `https://github.com/${REPOSITORY}/releases/download/${EXTENSION_MANIFEST_TAG}/${UPDATES_FILE}`,
    );

    expect(build('firefox').browser_specific_settings?.gecko?.update_url).toBeUndefined();
  });

  it('tells Chrome nothing about updates: the browser only trusts its own store', () => {
    for (const target of ['chrome', 'chrome-dev'] as const) {
      expect(JSON.stringify(manifestFor(target, facts))).not.toMatch(/update_url/);
    }
  });

  it('refuses unknown targets', () => {
    expect(() => build('edge' as unknown as 'chrome')).toThrow('Unknown build target');
  });
});
