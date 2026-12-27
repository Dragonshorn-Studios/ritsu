import type { BrowserProfile, CookieBrowser, CookieMode, PoTokenMode } from './types';

/** Said where Opera's cookies are chosen: yt-dlp reads it as having one profile. */
export const OPERA_SINGLE_PROFILE =
  'yt-dlp reads Opera as having a single profile: there is nothing to choose.';

/**
 * How a browser's profile reads in a list: its name, whether it is the
 * default, and whether it holds no cookies yet, so that it is not picked for
 * what it cannot do.
 */
export function profileLabel(profile: BrowserProfile): string {
  return `${profile.label}${profile.isDefault ? ' (default)' : ''}${
    profile.hasCookies ? '' : ' — no cookies yet'
  }`;
}

/**
 * The profile of `browser` that a choice starts from: one that holds cookies,
 * and among those the default first.
 */
export function firstProfile(
  profiles: BrowserProfile[],
  browser: CookieBrowser,
): BrowserProfile | undefined {
  return (
    profiles.find((p) => p.browser === browser && p.hasCookies) ??
    profiles.find((p) => p.browser === browser)
  );
}

/** Whether choosing cookies mode `mode` needs a file picked first. From a file is saved only with one. */
export function needsCookiesFile(mode: CookieMode, filePath: string | null): boolean {
  return mode === 'file' && !filePath;
}

/**
 * The PO Token server address as it is saved: trimmed, without trailing
 * slashes. `null` when nothing was typed.
 */
export function normalizeServerUrl(draft: string): string | null {
  const trimmed = draft.trim().replace(/\/+$/, '');
  return trimmed || null;
}

/**
 * Whether closing the setup wizard without saving should stop the built-in
 * PO Token server: it runs for settings that were never saved, and no saved
 * setting asks for it, so nothing else would stop it. Not behind an install
 * in flight, which the stop would wait for.
 */
export function stopServerOnWizardClose(
  savedMode: PoTokenMode,
  managedRunning: boolean,
  installing: boolean,
): boolean {
  return savedMode !== 'managedNode' && managedRunning && !installing;
}
