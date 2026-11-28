import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  MANIFEST_TAG,
  buildManifest,
  parseArguments,
  releaseUrl,
  versionOfTag,
  writeManifest,
} from './release-manifest.mjs';

const dirs: string[] = [];
const dir = () => {
  const created = mkdtempSync(join(tmpdir(), 'ritsu-manifest-'));
  dirs.push(created);
  return created;
};

afterEach(() => {
  for (const created of dirs.splice(0)) {
    rmSync(created, { recursive: true, force: true });
  }
});

const SIGNATURE = 'untrusted comment: signature from tauri secret key\nRUQ...\ntrusted comment: ...';

describe('the tag of an app release', () => {
  it('carries the version', () => {
    expect(versionOfTag('app-v0.1.1')).toBe('0.1.1');
    expect(versionOfTag('app-v1.2.3-beta.1')).toBe('1.2.3-beta.1');
  });

  it('is refused when it is anything else', () => {
    for (const tag of ['ext-v0.1.1', 'v0.1.1', 'app-v0.1', 'app-v0.1.1+build', MANIFEST_TAG, undefined]) {
      expect(() => versionOfTag(tag)).toThrow(/not the tag of an app release/);
    }
  });
});

describe('the manifest', () => {
  const common = {
    version: '0.1.1',
    tag: 'app-v0.1.1',
    repo: 'Dragonshorn-Studios/ritsu',
    installer: 'target/release/bundle/nsis/Ritsu_0.1.1_x64-setup.exe',
    signature: SIGNATURE,
    publishedAt: new Date('2026-11-28T19:30:00Z'),
  };

  it('points installed apps at the signed installer of the release', () => {
    const manifest = buildManifest(common);

    expect(manifest.version).toBe('0.1.1');
    expect(manifest.pub_date).toBe('2026-11-28T19:30:00.000Z');
    expect(manifest.notes).toBe(
      'Ritsu 0.1.1. Release notes: https://github.com/Dragonshorn-Studios/ritsu/releases/tag/app-v0.1.1',
    );
    expect(Object.keys(manifest.platforms)).toEqual(['windows-x86_64']);
    expect(manifest.platforms['windows-x86_64']).toEqual({
      signature: SIGNATURE,
      url: 'https://github.com/Dragonshorn-Studios/ritsu/releases/download/app-v0.1.1/Ritsu_0.1.1_x64-setup.exe',
    });
  });

  it('escapes what a file name may contain', () => {
    expect(releaseUrl('Dragonshorn-Studios/ritsu', 'app-v1.0.0', 'Ritsu 1.0.0 #1.exe')).toBe(
      'https://github.com/Dragonshorn-Studios/ritsu/releases/download/app-v1.0.0/Ritsu%201.0.0%20%231.exe',
    );
  });

  it('is read for the installer next to it, signature included', () => {
    const root = dir();
    const installer = join(root, 'Ritsu_0.1.1_x64-setup.exe');
    writeFileSync(installer, 'not really an installer');
    writeFileSync(`${installer}.sig`, `${SIGNATURE}\n`);
    const out = join(root, 'out', 'latest.json');

    const manifest = writeManifest({ installer, tag: 'app-v0.1.1', repo: 'Dragonshorn-Studios/ritsu', out });

    expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual(manifest);
    expect(manifest.platforms['windows-x86_64'].signature).toBe(SIGNATURE);
  });

  it('is not written without a signature, or for another version', () => {
    const root = dir();
    const installer = join(root, 'Ritsu_0.1.1_x64-setup.exe');
    writeFileSync(installer, 'not really an installer');
    const options = { tag: 'app-v0.1.1', repo: 'Dragonshorn-Studios/ritsu', out: join(root, 'latest.json') };

    expect(() => writeManifest({ ...options, installer })).toThrow(/\.sig" is missing/);
    expect(() => writeManifest({ ...options, installer: join(root, 'Ritsu_0.1.0_x64-setup.exe') })).toThrow(
      /does not carry version 0\.1\.1/,
    );
    expect(() => writeManifest({ ...options, tag: 'ext-v0.1.1', installer })).toThrow(/not the tag of an app release/);
    expect(existsSync(join(root, 'latest.json'))).toBe(false);
  });
});

describe('the command line', () => {
  it('takes pairs of a name and a value', () => {
    expect(parseArguments(['--tag', 'app-v0.1.1', '--repo', 'Dragonshorn-Studios/ritsu'])).toEqual({
      tag: 'app-v0.1.1',
      repo: 'Dragonshorn-Studios/ritsu',
    });
    expect(parseArguments([])).toEqual({});
  });

  it('is refused when a value is missing', () => {
    expect(() => parseArguments(['--tag'])).toThrow(/Expected "--name value"/);
    expect(() => parseArguments(['--tag', '--repo', 'x'])).toThrow(/Expected "--name value"/);
  });
});
