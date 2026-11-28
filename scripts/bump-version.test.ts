import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import { bump } from './bump-version.mjs';
import { versionOfTag } from './release-manifest.mjs';
import { isVersion } from './semver.mjs';

const roots: string[] = [];
const root = () => {
  const dir = mkdtempSync(join(tmpdir(), 'ritsu-bump-'));
  roots.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of roots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A small repository with the files that hold the versions. */
function repository(overrides: Record<string, string> = {}) {
  const dir = root();
  const files: Record<string, string> = {
    'apps/desktop/src-tauri/tauri.conf.json': '{\n  "productName": "Ritsu",\n  "version": "0.1.0",\n  "identifier": "info.dragonshorn.ritsu"\n}\n',
    'apps/desktop/src-tauri/Cargo.toml': '[package]\nname = "ritsu"\nversion = "0.1.0"\n\n[dependencies]\ntauri = { version = "2", features = [] }\n',
    'Cargo.lock':
      '[[package]]\nname = \"ritsu\"\nversion = \"0.1.0\"\ndependencies = [\n "log",\n]\n\n[[package]]\nname = "ritsu-core"\nversion = "0.1.0"\n',
    'apps/desktop/package.json': '{\n  "name": "@ritsu/desktop",\n  "version": "0.1.0",\n  "dependencies": {\n    "@tauri-apps/api": "^2.12.5"\n  }\n}\n',
    'apps/extension/package.json': '{\n  "name": "@ritsu/extension",\n  "version": "0.1.0",\n  "devDependencies": {\n    "web-ext": "^10.8.0"\n  }\n}\n',
    'package-lock.json':
      '{\n  "packages": {\n    "apps/desktop": {\n      "name": "@ritsu/desktop",\n      "version": "0.1.0",\n      "dependencies": {}\n    },\n    "apps/extension": {\n      "name": "@ritsu/extension",\n      "version": "0.1.0",\n      "dependencies": {}\n    }\n  }\n}\n',
    ...overrides,
  };
  for (const [file, text] of Object.entries(files)) {
    const path = join(dir, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  return dir;
}

const read = (dir: string, file: string) => readFileSync(join(dir, file), 'utf8');

describe('bumping the app version', () => {
  it('sets the new version in every file that holds it', () => {
    const dir = repository();
    const { tag, changed } = bump(dir, 'app', '0.2.0');

    expect(tag).toBe('app-v0.2.0');
    expect(changed.map((change) => change.file)).toEqual([
      'apps/desktop/src-tauri/tauri.conf.json',
      'apps/desktop/src-tauri/Cargo.toml',
      'Cargo.lock',
      'apps/desktop/package.json',
      'package-lock.json',
    ]);
    expect(read(dir, 'apps/desktop/src-tauri/tauri.conf.json')).toContain('"version": "0.2.0"');
    expect(read(dir, 'apps/desktop/src-tauri/Cargo.toml')).toContain('version = "0.2.0"');
    expect(read(dir, 'apps/desktop/src-tauri/Cargo.toml')).toContain('tauri = { version = "2", features = [] }');
    // The core crate has a version of its own; it is left alone.
    expect(read(dir, 'Cargo.lock')).toMatch(/name = "ritsu"\r?\nversion = "0.2.0"/);
    expect(read(dir, 'Cargo.lock')).toMatch(/name = "ritsu-core"\r?\nversion = "0.1.0"/);
    expect(read(dir, 'apps/desktop/package.json')).toContain('"version": "0.2.0"');
    expect(read(dir, 'package-lock.json')).toMatch(/"apps\/desktop": \{\s*"name": "@ritsu\/desktop",\s*"version": "0.2.0"/);
    expect(read(dir, 'package-lock.json')).toMatch(/"apps\/extension": \{\s*"name": "@ritsu\/extension",\s*"version": "0.1.0"/);
  });

  it('sets the extension version without touching the app', () => {
    const dir = repository();
    const { tag, changed } = bump(dir, 'extension', '0.1.1');

    expect(tag).toBe('ext-v0.1.1');
    expect(changed.map((change) => [change.file, change.from, change.to])).toEqual([
      ['apps/extension/package.json', '0.1.0', '0.1.1'],
      ['package-lock.json', '0.1.0', '0.1.1'],
    ]);
    expect(read(dir, 'apps/extension/package.json')).toContain('"version": "0.1.1"');
    expect(read(dir, 'apps/extension/package.json')).toContain('"web-ext": "^10.8.0"');
    expect(read(dir, 'apps/desktop/package.json')).toContain('"version": "0.1.0"');
  });

  it('changes nothing when one file does not match', () => {
    const dir = repository({
      'Cargo.lock': '[[package]]\nname = "something-else"\nversion = "0.1.0"\n',
    });

    expect(() => bump(dir, 'app', '0.2.0')).toThrow(/Cargo\.lock: expected to find the version once, found it 0 times/);
    expect(read(dir, 'apps/desktop/package.json')).toContain('"version": "0.1.0"');
    expect(read(dir, 'apps/desktop/src-tauri/tauri.conf.json')).toContain('"version": "0.1.0"');
  });

  it('changes nothing when the files disagree about the current version', () => {
    const dir = repository({ 'apps/desktop/package.json': '{\n  "name": "@ritsu/desktop",\n  "version": "0.1.1"\n}\n' });

    expect(() => bump(dir, 'app', '0.2.0')).toThrow(/disagree about the current version/);
    expect(read(dir, 'apps/desktop/package.json')).toContain('"version": "0.1.1"');
  });

  it('refuses a version that is not one, or the one it already has', () => {
    const dir = repository();

    expect(() => bump(dir, 'app', '0.2')).toThrow(/is not a version/);
    expect(() => bump(dir, 'app', '0.1.0')).toThrow(/is at 0\.1\.0 already/);
    expect(() => bump(dir, 'plugin', '0.2.0')).toThrow(/Say what to version/);
  });

  it('refuses build metadata, which a release tag could not carry', () => {
    const dir = repository();

    expect(() => bump(dir, 'app', '1.2.3+build.1')).toThrow(/Build metadata after a plus is not accepted/);
    expect(read(dir, 'apps/desktop/package.json')).toContain('"version": "0.1.0"');
  });

  it('accepts exactly the versions a release can be named by', () => {
    const dir = repository();

    // Setting the version and naming the release share one pattern, so that
    // the one never accepts what the other refuses, ten minutes into a build.
    for (const version of ['0.1.1', '1.2.3', '1.0.0-beta.1', '2.0.0-rc.2']) {
      expect(() => versionOfTag(`app-v${version}`)).not.toThrow();
    }
    expect(() => bump(dir, 'extension', '1.0.0-beta.1')).not.toThrow();
    const set = read(dir, 'apps/extension/package.json').match(/"version": "([^"]+)"/)?.[1];
    expect(isVersion(set)).toBe(true);
  });
});

describe('the name of the script', () => {
  it('is not one that npm runs on its own', () => {
    // npm runs a script called "version" when `npm version` or `npm publish`
    // is used, with no arguments for it. None of these names may be taken.
    const hooks = [
      'preinstall', 'install', 'postinstall', 'dependencies',
      'prepublish', 'prepare', 'prepublishOnly', 'prepack', 'postpack',
      'preversion', 'version', 'postversion',
    ];
    const { scripts } = JSON.parse(readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../package.json'), 'utf8'));

    for (const hook of hooks) {
      expect(scripts, `the script "${hook}" would be run by npm itself`).not.toHaveProperty(hook);
    }
    expect(scripts.bump).toBe('node scripts/bump-version.mjs');
  });
});
