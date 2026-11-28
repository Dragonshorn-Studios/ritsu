// Runs scripts/publish-release.ps1 the way the release workflows do, with a
// stand-in for gh that writes down every call. That is the only way to test
// the publishing: on GitHub it runs for a real release and nowhere else.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import { EXTENSION_MANIFEST_TAG } from './extension-updates.mjs';
import { MANIFEST_TAG } from './release-manifest.mjs';
import { tagFor } from './semver.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const script = resolve(here, 'publish-release.ps1');

// A stand-in for gh. It records each call, one line of tab-separated
// arguments, and answers like GitHub would for the releases the test says
// exist: `view` succeeds for those and fails for any other, `download` hands
// out the published manifest if there is one.
const GH_STAND_IN = `
function gh {
    param([Parameter(ValueFromRemainingArguments = $true)] [string[]] $Arguments)
    Add-Content -LiteralPath $env:GH_RECORD -Value ($Arguments -join [char]9)
    $scenario = Get-Content -LiteralPath $env:GH_SCENARIO -Raw | ConvertFrom-Json
    $code = 0
    if ($Arguments[0] -eq 'release' -and $Arguments[1] -eq 'view' -and $scenario.existing -notcontains $Arguments[2]) { $code = 1 }
    if ($Arguments[0] -eq 'release' -and $Arguments[1] -eq 'download') {
        if ($scenario.published) {
            $at = [Array]::IndexOf($Arguments, '--output')
            Copy-Item -LiteralPath $scenario.published -Destination $Arguments[$at + 1]
        } else {
            $code = 1
        }
    }
    $global:LASTEXITCODE = $code
}
`;

const pwsh = spawnSync('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], { stdio: 'ignore' });

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface Published {
  /** Tags of the releases that exist already. */
  existing: string[];
  /** The version the shared manifest names already, when it has been published. */
  published?: string;
}

function manifestFor(kind: 'app' | 'extension', version: string) {
  return kind === 'app'
    ? { version }
    : { addons: { 'ritsu@dragonshorn.info': { updates: [{ version }] } } };
}

/** Runs the script once; returns its exit status, its output and the calls gh received. */
function run(args: { kind: 'app' | 'extension'; candidate: string; published: Published; assets: string[]; withManifest: boolean; missingFile?: string }) {
  const dir = mkdtempSync(join(tmpdir(), 'ritsu-publish-'));
  dirs.push(dir);
  const manifestName = args.kind === 'app' ? 'latest.json' : 'updates.json';
  const assets = args.assets.map((name) => {
    writeFileSync(join(dir, name), 'not really');
    return join(dir, name);
  });
  if (args.withManifest) {
    writeFileSync(join(dir, manifestName), JSON.stringify(manifestFor(args.kind, args.candidate)));
  }
  const sharedTag = args.kind === 'app' ? MANIFEST_TAG : EXTENSION_MANIFEST_TAG;
  let publishedFile: string | null = null;
  if (args.published.published) {
    publishedFile = join(dir, 'published.json');
    writeFileSync(publishedFile, JSON.stringify(manifestFor(args.kind, args.published.published)));
  }
  const record = join(dir, 'calls.txt');
  const scenario = join(dir, 'scenario.json');
  writeFileSync(record, '');
  writeFileSync(
    scenario,
    JSON.stringify({ existing: [...args.published.existing, ...(publishedFile ? [sharedTag] : [])], published: publishedFile }),
  );
  writeFileSync(join(dir, 'gh.ps1'), GH_STAND_IN);
  const files = [...assets, ...(args.missingFile ? [args.missingFile] : [])];
  writeFileSync(
    join(dir, 'run.ps1'),
    [
      '$ErrorActionPreference = "Stop"',
      `. "${join(dir, 'gh.ps1')}"`,
      `& "${script}" -Kind ${args.kind} -Tag ${tagFor(args.kind, args.candidate)} -Repository someone/ritsu -Title "A title" -Notes "the notes" `
        + (args.withManifest ? `-Manifest "${join(dir, manifestName)}" ` : '')
        + `-Assets @(${files.map((file) => `"${file}"`).join(', ')})`
        + (args.kind === 'app' ? ' -GenerateNotes' : ''),
    ].join('\n') + '\n',
  );

  const result = spawnSync('pwsh', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(dir, 'run.ps1')], {
    encoding: 'utf8',
    env: { ...process.env, GH_RECORD: record, GH_SCENARIO: scenario },
  });
  // Add-Content ends lines with a carriage return too, on Windows.
  const calls = readFileSync(record, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => line.split('\t'));
  return { status: result.status, stderr: result.stderr, dir, calls };
}

/** Each call as "release what which-tag", which is what tells the steps apart. */
const steps = (calls: string[][]) => calls.map((call) => call.slice(0, 3).join(' '));

/** The call without the paths of the files in it, which differ from run to run. */
const withoutFiles = (dir: string, call: string[]) => call.filter((argument) => !argument.startsWith(dir));

/** The files of a call, by name. */
const files = (dir: string, call: string[]) =>
  call.filter((argument) => argument.startsWith(dir)).map((argument) => argument.slice(dir.length + 1));

describe.skipIf(pwsh.status !== 0)('publishing a release', () => {
  const installer = { assets: ['Ritsu_0.1.1_x64-setup.exe', 'Ritsu_0.1.1_x64-setup.exe.sig'], withManifest: true };

  it('makes a first app release, and gives the shared manifest a release of its own', () => {
    const { calls, dir } = run({ kind: 'app', candidate: '0.1.1', published: { existing: [] }, ...installer });

    expect(steps(calls)).toEqual([
      `release download ${MANIFEST_TAG}`, // nothing is published yet, so this comes back empty-handed
      'release view app-v0.1.1', // the release of the tag does not exist...
      'release create app-v0.1.1', // ...and is made
      'release edit app-v0.1.1', // nothing older is in the way, so it may be "Latest"
      `release view ${MANIFEST_TAG}`, // the release of the shared manifest does not exist either...
      `release create ${MANIFEST_TAG}`, // ...and is made as well
    ]);
    expect(withoutFiles(dir, calls[2])).toEqual([
      'release',
      'create',
      'app-v0.1.1',
      '--title',
      'A title',
      '--notes',
      'the notes',
      '--latest=false',
      '--generate-notes',
    ]);
    // The installer with its signature, and this release's own copy of the manifest.
    expect(files(dir, calls[2])).toEqual(['Ritsu_0.1.1_x64-setup.exe', 'Ritsu_0.1.1_x64-setup.exe.sig', 'latest.json']);
    expect(withoutFiles(dir, calls[3])).toEqual(['release', 'edit', 'app-v0.1.1', '--latest']);
    expect(withoutFiles(dir, calls[5])).toEqual([
      'release',
      'create',
      MANIFEST_TAG,
      '--title',
      'Ritsu updates',
      '--notes',
      expect.stringContaining('latest.json'),
      '--prerelease',
      '--latest=false',
    ]);
    expect(files(dir, calls[5])).toEqual(['latest.json']);
  });

  it('moves the shared manifest on for a newer release', () => {
    const { calls, dir } = run({ kind: 'app', candidate: '0.1.2', published: { existing: [MANIFEST_TAG], published: '0.1.1' }, ...installer });

    expect(steps(calls)).toEqual([
      `release download ${MANIFEST_TAG}`, // the published manifest, 0.1.1
      'release view app-v0.1.2',
      'release create app-v0.1.2',
      'release edit app-v0.1.2',
      `release view ${MANIFEST_TAG}`,
      `release upload ${MANIFEST_TAG}`,
    ]);
    expect(withoutFiles(dir, calls[5])).toEqual(['release', 'upload', MANIFEST_TAG, '--clobber']);
    expect(files(dir, calls[5])).toEqual(['latest.json']);
  });

  it('replaces the files when the release of the tag exists already', () => {
    const { calls, dir } = run({
      kind: 'app',
      candidate: '0.1.2',
      published: { existing: ['app-v0.1.2', MANIFEST_TAG], published: '0.1.2' },
      ...installer,
    });

    expect(steps(calls)).toEqual([
      `release download ${MANIFEST_TAG}`,
      'release view app-v0.1.2',
      'release upload app-v0.1.2', // the same release again: the files are replaced
      'release edit app-v0.1.2',
      `release view ${MANIFEST_TAG}`,
      `release upload ${MANIFEST_TAG}`,
    ]);
    expect(files(dir, calls[2])).toEqual(['Ritsu_0.1.1_x64-setup.exe', 'Ritsu_0.1.1_x64-setup.exe.sig', 'latest.json']);
    expect(withoutFiles(dir, calls[2])).toEqual(['release', 'upload', 'app-v0.1.2', '--clobber']);
  });

  it('leaves the shared manifest and the Latest mark alone for a release older than the published one', () => {
    const { calls, dir } = run({ kind: 'app', candidate: '0.1.0', published: { existing: [MANIFEST_TAG], published: '0.1.1' }, ...installer });

    // The published manifest is there and is newer. The release of the tag
    // gets its files, and that is all.
    expect(steps(calls)).toEqual(['release download app-latest', 'release view app-v0.1.0', 'release create app-v0.1.0']);
    expect(files(dir, calls[2])).toEqual(['Ritsu_0.1.1_x64-setup.exe', 'Ritsu_0.1.1_x64-setup.exe.sig', 'latest.json']);
  });

  it('publishes an extension release without a manifest, as one without a signed build is', () => {
    const { calls, dir } = run({
      kind: 'extension',
      candidate: '0.1.1',
      published: { existing: [] },
      assets: ['ritsu-0.1.1-chrome.zip', 'ritsu-0.1.1-firefox.zip'],
      withManifest: false,
    });

    expect(steps(calls)).toEqual(['release view ext-v0.1.1', 'release create ext-v0.1.1']);
    expect(withoutFiles(dir, calls[1])).toEqual([
      'release',
      'create',
      'ext-v0.1.1',
      '--title',
      'A title',
      '--notes',
      'the notes',
      '--latest=false',
    ]);
    expect(files(dir, calls[1])).toEqual(['ritsu-0.1.1-chrome.zip', 'ritsu-0.1.1-firefox.zip']);
  });

  it('gives an extension release with a signed build its update manifest, the same way as the app', () => {
    const { calls, dir } = run({
      kind: 'extension',
      candidate: '0.1.1',
      published: { existing: [] },
      assets: ['ritsu-0.1.1-chrome.zip', 'ritsu-0.1.1.xpi'],
      withManifest: true,
    });

    expect(steps(calls)).toEqual([
      `release download ${EXTENSION_MANIFEST_TAG}`,
      'release view ext-v0.1.1',
      'release create ext-v0.1.1',
      `release view ${EXTENSION_MANIFEST_TAG}`,
      `release create ${EXTENSION_MANIFEST_TAG}`,
    ]);
    expect(files(dir, calls[2])).toEqual(['ritsu-0.1.1-chrome.zip', 'ritsu-0.1.1.xpi', 'updates.json']);
    expect(withoutFiles(dir, calls[4])).toEqual([
      'release',
      'create',
      EXTENSION_MANIFEST_TAG,
      '--title',
      'Ritsu extension updates',
      '--notes',
      expect.stringContaining('updates.json'),
      '--prerelease',
      '--latest=false',
    ]);
    expect(files(dir, calls[4])).toEqual(['updates.json']);
  });

  it('publishes nothing while a file is missing', () => {
    const { status, stderr, calls } = run({
      kind: 'app',
      candidate: '0.1.1',
      published: { existing: [] },
      assets: [],
      withManifest: true,
      missingFile: join(tmpdir(), 'ritsu-nowhere', 'missing.exe'),
    });

    expect(status).not.toBe(0);
    expect(stderr).toMatch(/There is no file ".*missing\.exe" to publish/);
    expect(calls).toEqual([]);
  });
});
