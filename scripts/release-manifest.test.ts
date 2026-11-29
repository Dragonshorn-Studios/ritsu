import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import { MANIFEST_TAG, OLDER, buildManifest, mayReplace, parseArguments, releaseUrl, versionOfTag, writeManifest } from './release-manifest.mjs';
import { REPOSITORY } from './repository.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const script = resolve(here, 'release-manifest.mjs');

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

const SIGNATURE = 'untrusted comment: signature from tauri secret key\nRUQ...\ntrusted comment: ...';

describe('the tag of an app release', () => {
  it('carries the version', () => {
    expect(versionOfTag('app-v0.1.1')).toBe('0.1.1');
    expect(versionOfTag('app-v1.2.3-beta.1')).toBe('1.2.3-beta.1');
  });

  it('is refused when it is anything else', () => {
    for (const tag of ['ext-v0.1.1', 'v0.1.1', 'app-v0.1', 'app-v0.1.1+build', 'app-v01.1.1', MANIFEST_TAG, undefined]) {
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

describe('replacing the published manifest', () => {
  const published = { version: '0.1.1' };

  it('is allowed for a newer release and for the same one again', () => {
    expect(mayReplace(published, { version: '0.1.2' })).toBe(true);
    expect(mayReplace(published, { version: '1.0.0' })).toBe(true);
    expect(mayReplace(published, { version: '0.1.1' })).toBe(true);
  });

  it('is refused for an older one, so that running it again turns nothing back', () => {
    expect(mayReplace(published, { version: '0.1.0' })).toBe(false);
    expect(mayReplace(published, { version: '0.0.9' })).toBe(false);
    expect(mayReplace({ version: '1.0.0' }, { version: '1.0.0-rc.1' })).toBe(false);
  });

  it('is what the command says with its exit code', () => {
    const root = dir();
    const write = (name: string, version: string) => {
      const path = join(root, name);
      writeFileSync(path, JSON.stringify({ version }));
      return path;
    };
    const current = write('published.json', '0.1.1');

    const newer = run('compare', '--published', current, '--candidate', write('newer.json', '0.1.2'));
    expect(newer.code).toBe(0);
    expect(newer.output).toMatch(/Version 0\.1\.2 replaces the published 0\.1\.1/);

    const again = run('compare', '--published', current, '--candidate', write('again.json', '0.1.1'));
    expect(again.code).toBe(0);
    expect(again.output).toMatch(/is the one published already/);

    const older = run('compare', '--published', current, '--candidate', write('older.json', '0.1.0'));
    expect(older.code).toBe(OLDER);
    expect(older.output).toMatch(/Version 0\.1\.0 is older than the published 0\.1\.1/);
  });

  it('fails outright when a manifest cannot be read', () => {
    const root = dir();
    const candidate = join(root, 'candidate.json');
    writeFileSync(candidate, JSON.stringify({ version: '0.1.2' }));

    expect(run('compare', '--published', join(root, 'missing.json'), '--candidate', candidate).code).toBe(1);
    writeFileSync(join(root, 'broken.json'), '{"version": "not-a-version"}');
    expect(run('compare', '--published', join(root, 'broken.json'), '--candidate', candidate).code).toBe(1);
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

  it('names the tag that holds the shared manifest', () => {
    expect(run('tag')).toEqual({ code: 0, output: MANIFEST_TAG });
  });

  it('refuses a verb it does not know, and a write with a missing file', () => {
    expect(run('fly').code).toBe(2);
    expect(run('write', '--tag', 'app-v0.1.1').code).toBe(2);
  });
});

describe('written down once', () => {
  const root = resolve(here, '..');

  it('the app reads the manifest from the release the script names, in this repository', () => {
    const config = JSON.parse(readFileSync(resolve(root, 'apps/desktop/src-tauri/tauri.conf.json'), 'utf8'));

    expect(config.plugins.updater.endpoints).toEqual([releaseUrl(REPOSITORY, MANIFEST_TAG, 'latest.json')]);
  });

  // The release workflows publish to the repository they run in, which has to
  // be the one everything here names. GitHub says which one that is; nowhere
  // else is there anything to compare the name with, and a checkout need not
  // even have a remote.
  it.skipIf(!process.env.GITHUB_REPOSITORY)('is the repository the release workflows run in', () => {
    expect(process.env.GITHUB_REPOSITORY).toBe(REPOSITORY);
  });

  it('the workflow does not keep a copy of the name, nor does the script that publishes', () => {
    const workflow = readFileSync(resolve(root, '.github/workflows/release-app.yml'), 'utf8');
    const publish = readFileSync(resolve(root, 'scripts/publish-release.ps1'), 'utf8');

    expect(workflow).toMatch(/\.\/scripts\/publish-release\.ps1 -Kind app /);
    expect(workflow).not.toMatch(/\bapp-latest\b/);
    // Both ask the script that owns the name.
    expect(publish).toContain('Get-SharedTag $manifestScript');
    expect(publish).toContain('& node $Script tag');
    expect(publish).not.toMatch(/\bapp-latest\b/);
  });

  it('both workflows set right where the release stands, before anything is built', () => {
    // The only callers of that mode of the publish script. It has to run
    // before the build, so that a failed build cannot leave a release made on
    // GitHub as the "Latest" one.
    for (const [file, kind] of [
      ['release-app.yml', 'app'],
      ['release-extension.yml', 'extension'],
    ] as const) {
      const workflow = readFileSync(resolve(root, `.github/workflows/${file}`), 'utf8');
      // One step per block that starts with "- name:", "- uses:" or "- run:".
      const blocks = workflow.split(/(?=^      - (?:name|uses|run):)/m);
      const names = blocks.map((step) => (step.match(/^\s+- name: (.+)$|^\s+- uses: (.+)$/m) ?? []).slice(1, 3).filter(Boolean).join(' '));
      const at = names.indexOf('Set right where the release stands');

      // The step asks a script where "Latest" belongs, so it needs Node; and
      // it runs before any third-party code does (npm ci), let alone a build.
      expect(names[at - 1], `${file}: right after Node is set up`).toBe('actions/setup-node@v7');
      const installs = blocks.findIndex((block) => /^\s+- run: npm ci$/m.test(block));
      expect(installs, `${file}: npm ci is a step of its own`).toBeGreaterThan(0);
      expect(at, `${file}: before anything is installed or built`).toBeLessThan(installs);
      expect(blocks[at]).toContain("if: github.event_name == 'push'");
      expect(blocks[at]).toContain(`./scripts/publish-release.ps1 -PrepareOnly -Kind ${kind} -Tag $env:TAG -Repository $env:REPOSITORY`);
    }
  });

  it('the key reaches the signer as a file, and only in the step that signs', () => {
    const workflow = readFileSync(resolve(root, '.github/workflows/release-app.yml'), 'utf8');
    // One step per block that starts with "- name:" or "- uses:".
    const steps = workflow.split(/(?=^      - (?:name|uses):)/m);
    const names = (step: string) => (step.match(/^\s+- name: (.+)$|^\s+- uses: (.+)$/m) ?? []).slice(1, 3).filter(Boolean).join(' ');
    const sign = steps.find((step) => names(step) === 'Sign the installer');

    expect(sign).toMatch(/node scripts\/sign-installer\.mjs --key-file \$keyFile --version \$env:VERSION --installer \$installer/);
    // The signer reads TAURI_SIGNING_PRIVATE_KEY as its --private-key argument,
    // which cannot go together with --private-key-path: the first rehearsal on
    // GitHub failed on exactly that.
    expect(sign).not.toMatch(/^\s+TAURI_SIGNING_PRIVATE_KEY:/m);
    expect(sign).toMatch(/Remove-Item \$keyFile/);
    // No other step is handed the key.
    const others = steps.filter((step) => step !== sign && /secrets\.TAURI_SIGNING_PRIVATE_KEY\b/.test(step));
    expect(others.map(names)).toEqual(['Check the signing key']);
    // And the job as a whole does not pass it around either.
    expect(workflow).not.toMatch(/^env:\n(?:  .*\n)+/m);
  });
});
