import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import {
  EXTENSION_MANIFEST_TAG,
  UPDATES_FILE,
  addOnId,
  buildUpdates,
  newestVersion,
  updatesUrl,
  writeUpdates,
} from './extension-updates.mjs';
import { OLDER } from './release-manifest.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const script = resolve(here, 'extension-updates.mjs');

const dirs: string[] = [];
const dir = () => {
  const created = mkdtempSync(join(tmpdir(), 'ritsu-updates-'));
  dirs.push(created);
  return created;
};

afterEach(() => {
  for (const created of dirs.splice(0)) {
    rmSync(created, { recursive: true, force: true });
  }
});

/** Runs the script as the workflow does, and returns its exit code and what it printed. */
function run(...args: string[]) {
  try {
    const output = execFileSync(process.execPath, [script, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { code: 0, output: output.trim() };
  } catch (error) {
    const failure = error as { status?: number; stderr?: string; stdout?: string };
    return { code: failure.status ?? 1, output: `${failure.stdout ?? ''}${failure.stderr ?? ''}`.trim() };
  }
}

describe('the address Firefox reads the manifest at', () => {
  it('is the one fixed release', () => {
    expect(updatesUrl('Dragonshorn-Studios/ritsu')).toBe(
      'https://github.com/Dragonshorn-Studios/ritsu/releases/download/ext-latest/updates.json',
    );
    expect(UPDATES_FILE).toBe('updates.json');
    expect(EXTENSION_MANIFEST_TAG).toBe('ext-latest');
  });

  it('is printed by the script, so that it is written down once', () => {
    expect(run('tag')).toEqual({ code: 0, output: 'ext-latest' });
  });
});

describe('the manifest', () => {
  it('names the signed file of the version, for the add-on Firefox knows', () => {
    const manifest = buildUpdates({
      id: 'ritsu@dragonshorn.info',
      version: '0.1.1',
      xpiUrl: 'https://example.com/ritsu-0.1.1.xpi',
      infoUrl: 'https://example.com/releases/ext-v0.1.1',
    });

    // The shape is Firefox's: addons, by id, each with its updates.
    expect(manifest).toEqual({
      addons: {
        'ritsu@dragonshorn.info': {
          updates: [
            {
              version: '0.1.1',
              update_link: 'https://example.com/ritsu-0.1.1.xpi',
              update_info_url: 'https://example.com/releases/ext-v0.1.1',
            },
          ],
        },
      },
    });
  });

  it('is written for a signed file, with the address that file will have', () => {
    const root = dir();
    const xpi = join(root, 'ritsu-0.1.1.xpi');
    writeFileSync(xpi, 'not really signed');

    const manifest = writeUpdates({ xpi, tag: 'ext-v0.1.1', repo: 'Dragonshorn-Studios/ritsu', out: join(root, 'out', 'updates.json') });

    expect(JSON.parse(readFileSync(join(root, 'out', 'updates.json'), 'utf8'))).toEqual(manifest);
    expect(manifest.addons['ritsu@dragonshorn.info'].updates[0]).toEqual({
      version: '0.1.1',
      update_link: 'https://github.com/Dragonshorn-Studios/ritsu/releases/download/ext-v0.1.1/ritsu-0.1.1.xpi',
      update_info_url: 'https://github.com/Dragonshorn-Studios/ritsu/releases/tag/ext-v0.1.1',
    });
  });

  it('takes the add-on id from the ids the whole project shares', () => {
    const root = dir();
    const xpi = join(root, 'ritsu-0.1.1.xpi');
    writeFileSync(xpi, 'not really signed');

    const manifest = writeUpdates({ xpi, tag: 'ext-v0.1.1', repo: 'someone/ritsu', out: join(root, 'updates.json') });

    expect(Object.keys(manifest.addons)).toEqual([addOnId(resolve(here, '..'))]);
    expect(addOnId(resolve(here, '..'))).toMatch(/^[^@]+@.+\..+$/);
  });

  it('is not written for a file of another version, or for a tag of the app', () => {
    const root = dir();
    const xpi = join(root, 'ritsu-0.1.0.xpi');
    writeFileSync(xpi, 'not really signed');

    expect(() => writeUpdates({ xpi, tag: 'ext-v0.1.1', repo: 'someone/ritsu', out: join(root, 'a.json') })).toThrow(
      /does not carry version 0\.1\.1/,
    );
    expect(() => writeUpdates({ xpi, tag: 'app-v0.1.0', repo: 'someone/ritsu', out: join(root, 'b.json') })).toThrow(
      /not the tag of an extension release/,
    );
    expect(readdirSync(root).sort()).toEqual(['ritsu-0.1.0.xpi']);
  });
});

describe('replacing the published manifest', () => {
  const manifestOf = (...versions: string[]) => ({
    addons: {
      'ritsu@dragonshorn.info': {
        updates: versions.map((version) => ({ version, update_link: `https://example.com/${version}.xpi` })),
      },
    },
  });

  it('goes by the newest version any entry names', () => {
    expect(newestVersion(manifestOf('0.1.0', '0.1.2', '0.1.1'))).toBe('0.1.2');
    expect(newestVersion(manifestOf('1.0.0-rc.1', '1.0.0'))).toBe('1.0.0');
    expect(newestVersion(manifestOf('0.1.0'))).toBe('0.1.0');
  });

  it('is refused when nothing usable is named', () => {
    expect(() => newestVersion({ addons: {} })).toThrow(/names no version/);
    expect(() => newestVersion({ addons: { x: { updates: [{ version: 'not-a-version' }] } } })).toThrow(/not a proper one/);
    expect(() => newestVersion(undefined)).toThrow();
  });

  it('is what the command says with its exit code', () => {
    const root = dir();
    const write = (name: string, ...versions: string[]) => {
      const path = join(root, name);
      writeFileSync(path, JSON.stringify(manifestOf(...versions)));
      return path;
    };
    const published = write('published.json', '0.1.0', '0.1.1');

    expect(run('compare', '--published', published, '--candidate', write('newer.json', '0.1.2'))).toEqual({
      code: 0,
      output: 'Version 0.1.2 replaces the published 0.1.1.',
    });
    expect(run('compare', '--published', published, '--candidate', write('same.json', '0.1.1')).code).toBe(0);
    expect(run('compare', '--published', published, '--candidate', write('older.json', '0.1.0'))).toEqual({
      code: OLDER,
      output: 'Version 0.1.0 is older than the published 0.1.1. The shared manifest stays.',
    });
    expect(run('compare', '--published', join(root, 'missing.json'), '--candidate', published).code).toBe(1);
  });
});

describe('written down once', () => {
  const workflow = readFileSync(resolve(root, '.github/workflows/release-extension.yml'), 'utf8');

  it('the release workflow writes the manifest for the signed file, and only then', () => {
    expect(workflow).toContain(
      'node scripts/extension-updates.mjs write --xpi $xpi --tag $env:TAG --repo $env:REPOSITORY --out apps/extension/dist/updates.json',
    );
    expect(workflow).toMatch(/name: Write the update manifest\n\s+if: steps\.decide\.outputs\.sign == 'true'/);
  });

  it('and hands it to the script that publishes, without keeping a copy of the name', () => {
    expect(workflow).toContain('-Manifest $manifest');
    expect(workflow).not.toMatch(/\bext-latest\b/);
  });
});
