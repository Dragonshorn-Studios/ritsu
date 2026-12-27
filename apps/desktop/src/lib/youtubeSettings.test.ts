import { describe, expect, it } from 'vitest';
import {
  needsCookiesFile,
  normalizeServerUrl,
  stopServerOnWizardClose,
} from './youtubeSettings';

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
