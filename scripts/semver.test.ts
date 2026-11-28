import { describe, expect, it } from 'vitest';

import { SEMVER, compareVersions, isVersion, tagFor, versionOfTag } from './semver.mjs';

describe('what counts as a version', () => {
  it('is three numbers, with an optional pre-release', () => {
    for (const version of ['0.1.0', '0.1.1', '1.2.3', '1.0.0-beta.1', '2.0.0-rc.2', '1.2.3-alpha', '10.20.30']) {
      expect(isVersion(version)).toBe(true);
    }
  });

  it('is not build metadata, padded zeroes, or anything else', () => {
    // A release tag cannot carry build metadata, so nothing here may accept it.
    for (const version of ['1.2.3+build.1', '01.2.3', '1.2', 'v1.2.3', '1.2.3-', 'latest', '', undefined, null]) {
      expect(isVersion(version as string)).toBe(false);
    }
    expect(SEMVER.test('1.2.3-01')).toBe(false);
  });
});

describe('comparing versions', () => {
  it('goes by the numbers, from the left', () => {
    expect(compareVersions('0.1.1', '0.1.0')).toBe(1);
    expect(compareVersions('0.1.0', '0.1.1')).toBe(-1);
    expect(compareVersions('0.2.0', '0.1.9')).toBe(1);
    expect(compareVersions('1.0.0', '0.9.9')).toBe(1);
    expect(compareVersions('1.0.10', '1.0.9')).toBe(1);
    expect(compareVersions('1.0.0', '1.0.0')).toBe(0);
  });

  it('puts a pre-release before the release it leads up to', () => {
    expect(compareVersions('1.0.0-rc.1', '1.0.0')).toBe(-1);
    expect(compareVersions('1.0.0', '1.0.0-rc.1')).toBe(1);
  });

  it('orders pre-releases the way semantic versioning does', () => {
    expect(compareVersions('1.0.0-alpha', '1.0.0-alpha.1')).toBe(-1);
    expect(compareVersions('1.0.0-alpha.1', '1.0.0-alpha.beta')).toBe(-1);
    expect(compareVersions('1.0.0-alpha.beta', '1.0.0-beta')).toBe(-1);
    expect(compareVersions('1.0.0-beta.2', '1.0.0-beta.11')).toBe(-1);
    expect(compareVersions('1.0.0-beta.11', '1.0.0-rc.1')).toBe(-1);
    expect(compareVersions('1.0.0-rc.1', '1.0.0')).toBe(-1);
    expect(compareVersions('1.0.0-rc.1', '1.0.0-rc.1')).toBe(0);
  });

  it('refuses what is not a version', () => {
    expect(() => compareVersions('1.2.3+build', '1.2.3')).toThrow(/is not a version/);
    expect(() => compareVersions('1.2.3', undefined)).toThrow(/is not a version/);
  });
});

describe('release tags', () => {
  it('name the part that was released and its version', () => {
    expect(tagFor('app', '0.1.1')).toBe('app-v0.1.1');
    expect(tagFor('extension', '1.0.0-beta.1')).toBe('ext-v1.0.0-beta.1');
    expect(versionOfTag('app', 'app-v0.1.1')).toBe('0.1.1');
    expect(versionOfTag('extension', 'ext-v1.0.0-beta.1')).toBe('1.0.0-beta.1');
  });

  it('refuse a part that is not one, a version that is not one, and a tag of the other part', () => {
    expect(() => tagFor('plugin', '0.1.1')).toThrow(/Say what to version/);
    expect(() => tagFor('app', '1.2.3+build')).toThrow(/is not a version/);
    expect(() => versionOfTag('app', 'ext-v0.1.1')).toThrow(/not the tag of an app release/);
    expect(() => versionOfTag('extension', 'app-v0.1.1')).toThrow(/not the tag of an extension release/);
    expect(() => versionOfTag('app', 'app-v0.1.1+build')).toThrow(/not the tag of an app release/);
  });
});
