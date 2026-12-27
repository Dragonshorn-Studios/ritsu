import { describe, expect, it } from 'vitest';
import {
  firstProfile,
  needsCookiesFile,
  normalizeServerUrl,
  profileLabel,
  stopServerOnWizardClose,
} from './youtubeSettings';
import type { BrowserProfile } from './types';

describe('needsCookiesFile', () => {
  it('asks for a file only for file mode without one', () => {
    expect(needsCookiesFile('file', null)).toBe(true);
    expect(needsCookiesFile('file', '')).toBe(true);
    expect(needsCookiesFile('file', 'C:/Users/me/cookies.txt')).toBe(false);
    expect(needsCookiesFile('off', null)).toBe(false);
    expect(needsCookiesFile('browser', null)).toBe(false);
  });
});

describe('normalizeServerUrl', () => {
  it('trims what was typed and drops trailing slashes', () => {
    expect(normalizeServerUrl('  http://192.168.1.5:4416///  ')).toBe('http://192.168.1.5:4416');
    expect(normalizeServerUrl('http://127.0.0.1:4416/')).toBe('http://127.0.0.1:4416');
    expect(normalizeServerUrl('http://127.0.0.1:4416')).toBe('http://127.0.0.1:4416');
  });

  it('says null when nothing but blanks or slashes was typed', () => {
    expect(normalizeServerUrl('')).toBeNull();
    expect(normalizeServerUrl('   ')).toBeNull();
    expect(normalizeServerUrl('//')).toBeNull();
  });
});

describe('stopServerOnWizardClose', () => {
  it('stops a server that no saved setting asks for', () => {
    expect(stopServerOnWizardClose('off', true, false)).toBe(true);
    expect(stopServerOnWizardClose('external', true, false)).toBe(true);
  });

  it('leaves one that saved settings ask for, or that is not running', () => {
    expect(stopServerOnWizardClose('managedNode', true, false)).toBe(false);
    expect(stopServerOnWizardClose('off', false, false)).toBe(false);
  });

  it('does not stop behind an install in flight', () => {
    expect(stopServerOnWizardClose('off', true, true)).toBe(false);
  });
});

describe('profileLabel', () => {
  const profile = (over: Partial<BrowserProfile>): BrowserProfile => ({
    browser: 'firefox',
    id: 'abc123.default-release',
    label: 'default-release',
    isDefault: false,
    hasCookies: true,
    ...over,
  });

  it('names the default as that', () => {
    expect(profileLabel(profile({ isDefault: true }))).toBe('default-release (default)');
  });

  it('says of one that holds no cookies, that it does not', () => {
    expect(profileLabel(profile({ id: 'eeitq2bu.default', label: 'default', hasCookies: false }))).toBe(
      'default — no cookies yet',
    );
    expect(
      profileLabel(profile({ isDefault: true, hasCookies: false })),
    ).toBe('default-release (default) — no cookies yet');
  });
});

describe('firstProfile', () => {
  const inUse: BrowserProfile = {
    browser: 'firefox',
    id: 'jy6e5ydt.default-release',
    label: 'default-release',
    isDefault: true,
    hasCookies: true,
  };
  const neverUsed: BrowserProfile = {
    browser: 'firefox',
    id: 'eeitq2bu.default',
    label: 'default',
    isDefault: false,
    hasCookies: false,
  };
  const chromeDefault: BrowserProfile = {
    browser: 'chrome',
    id: 'Default',
    label: 'Default',
    isDefault: true,
    hasCookies: true,
  };

  it('starts from a profile that holds cookies, whichever comes first', () => {
    expect(firstProfile([neverUsed, inUse, chromeDefault], 'firefox')).toEqual(inUse);
    expect(firstProfile([neverUsed, inUse], 'chrome')).toBeUndefined();
  });

  it('and takes one without when that is all there is', () => {
    expect(firstProfile([neverUsed], 'firefox')).toEqual(neverUsed);
    expect(firstProfile([chromeDefault], 'chrome')).toEqual(chromeDefault);
  });
});
