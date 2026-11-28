import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

// Plain JavaScript with JSDoc types; the editor and `tsc` read those.
import { TARGETS, buildManifest, chromeExtensionId } from '../scripts/manifest.mjs';
import { EXTENSION_MANIFEST_TAG, REPOSITORY, UPDATES_FILE, updatesUrl } from '../../../scripts/extension-updates.mjs';

const here = (path: string) => fileURLToPath(new URL(`../${path}`, import.meta.url));
const json = (path: string) => JSON.parse(readFileSync(here(path), 'utf8'));

const publicKey = readFileSync(here('keys/chrome-dev.pub.key'), 'utf8');
const pkg = json('package.json');
const ids = json('../../packages/protocol/ids.json');

const build = (target: (typeof TARGETS)[number], firefoxUpdateUrl?: string) =>
  buildManifest({
    target,
    version: pkg.version,
    description: pkg.description,
    publicKey,
    firefoxId: ids.firefoxExtensionId,
    firefoxUpdateUrl,
  });

/** The repository this checkout came from, as `owner/name`. */
const repository = execFileSync('git', ['remote', 'get-url', 'origin'], {
  cwd: fileURLToPath(new URL('../../', import.meta.url)),
  encoding: 'utf8',
})
  .trim()
  .match(/[:/]([^/:]+\/[^/]+?)(?:\.git)?$/)?.[1];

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
      expect(manifest.permissions).toEqual(['nativeMessaging', 'contextMenus']);
      expect(manifest.host_permissions).toEqual(['*://*.youtube.com/*', '*://youtu.be/*']);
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

  it('tells Firefox where a copy installed from the signed file finds updates', () => {
    // That is what the build does; the release workflow publishes the
    // manifest at this address (scripts/extension-updates.mjs).
    const gecko = build('firefox', updatesUrl(REPOSITORY)).browser_specific_settings?.gecko;
    expect(gecko?.update_url).toBe(
      `https://github.com/${repository}/releases/download/${EXTENSION_MANIFEST_TAG}/${UPDATES_FILE}`,
    );

    // Without the address Firefox would look on addons.mozilla.org, where
    // Ritsu is not listed, and never find a newer version.
    expect(build('firefox').browser_specific_settings?.gecko?.update_url).toBeUndefined();
  });

  it('tells Chrome nothing about updates: the browser only trusts its own store', () => {
    for (const target of ['chrome', 'chrome-dev'] as const) {
      const manifest = build(target, updatesUrl(REPOSITORY));
      expect(JSON.stringify(manifest)).not.toMatch(/update_url/);
    }
  });

  it('refuses unknown targets', () => {
    expect(() => build('edge' as unknown as 'chrome')).toThrow('Unknown build target');
  });
});
