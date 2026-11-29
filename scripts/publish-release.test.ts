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
// out the published manifest if there is one. A call that begins with the
// words in `failOn` fails, as a call to GitHub can.
const GH_STAND_IN = `
function gh {
    param([Parameter(ValueFromRemainingArguments = $true)] [string[]] $Arguments)
    Add-Content -LiteralPath $env:GH_RECORD -Value ($Arguments -join [char]9)
    $scenario = Get-Content -LiteralPath $env:GH_SCENARIO -Raw | ConvertFrom-Json
    $code = 0
    if ($scenario.existing -notcontains $Arguments[2] -and $Arguments[1] -eq 'view') { $code = 1 }
    if ($Arguments[1] -eq 'download') {
        if ($scenario.published) {
            $at = [Array]::IndexOf($Arguments, '--output')
            Copy-Item -LiteralPath $scenario.published -Destination $Arguments[$at + 1]
        } else {
            $code = 1
        }
    }
    if ($scenario.failOn -and (($Arguments -join ' ') -like ($scenario.failOn + '*'))) { $code = 1 }
    $global:LASTEXITCODE = $code
}
`;

const pwsh = spawnSync('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], { stdio: 'ignore' });

// Not on GitHub here: a scenario adds it when it wants it.
const { GITHUB_SHA: _unusedSha, ...withoutGitHubSha } = process.env;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface Release {
  kind: 'app' | 'extension';
  /** The version this release is for. */
  version: string;
  /** The commit the run built from, as GitHub reports it in GITHUB_SHA; left out when not on GitHub. */
  sha?: string;
  /** Tags of the releases that exist already. */
  existing: string[];
  /** The version the shared manifest names already; left out when it cannot be fetched. */
  published?: string;
  /** Whether the shared manifest is handed out on download; it can fail. */
  downloadable?: boolean;
  /** The start of a call to gh that fails, when one does. */
  failOn?: string;
  assets: string[];
  withManifest: boolean;
}

function manifestFor(kind: 'app' | 'extension', version: string) {
  return kind === 'app'
    ? { version }
    : { addons: { 'ritsu@dragonshorn.info': { updates: [{ version }] } } };
}

/** Runs the script once; returns its exit status, its error output and the calls gh received. */
function publish(release: Release) {
  const dir = mkdtempSync(join(tmpdir(), 'ritsu-publish-'));
  dirs.push(dir);
  const sharedTag = release.kind === 'app' ? MANIFEST_TAG : EXTENSION_MANIFEST_TAG;
  const manifestName = release.kind === 'app' ? 'latest.json' : 'updates.json';
  const assets = release.assets.map((name) => {
    writeFileSync(join(dir, name), 'not really');
    return join(dir, name);
  });
  if (release.withManifest) {
    writeFileSync(join(dir, manifestName), JSON.stringify(manifestFor(release.kind, release.version)));
  }
  const publishedFile = join(dir, 'published.json');
  if (release.published) {
    writeFileSync(publishedFile, JSON.stringify(manifestFor(release.kind, release.published)));
  }
  const record = join(dir, 'calls.txt');
  const scenario = join(dir, 'scenario.json');
  writeFileSync(record, '');
  writeFileSync(
    scenario,
    JSON.stringify({
      existing: release.existing,
      published: release.published && release.downloadable !== false ? publishedFile : null,
      failOn: release.failOn ?? null,
    }),
  );
  writeFileSync(join(dir, 'gh.ps1'), GH_STAND_IN);
  writeFileSync(
    join(dir, 'run.ps1'),
    [
      '$ErrorActionPreference = "Stop"',
      `. "${join(dir, 'gh.ps1')}"`,
      `& "${script}" -Kind ${release.kind} -Tag ${tagFor(release.kind, release.version)} -Repository someone/ritsu -Title "A title" -Notes "the notes" `
        + (release.withManifest ? `-Manifest "${join(dir, manifestName)}" ` : '')
        + `-Assets @(${assets.map((file) => `"${file}"`).join(', ')})`
        + (release.kind === 'app' ? ' -GenerateNotes' : ''),
    ].join('\n') + '\n',
  );

  const result = spawnSync('pwsh', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(dir, 'run.ps1')], {
    encoding: 'utf8',
    // GITHUB_SHA is what GitHub sets for a run; a scenario says whether it is there.
    env: { ...withoutGitHubSha, ...(release.sha ? { GITHUB_SHA: release.sha } : {}), GH_RECORD: record, GH_SCENARIO: scenario },
  });
  // Add-Content ends lines with a carriage return too, on Windows.
  const calls = readFileSync(record, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => line.split('\t'));
  return { status: result.status, stderr: result.stderr, dir, calls };
}

/** A scenario that must succeed. Any error output, or an exit code other than zero, fails the test. */
function publishOk(release: Release) {
  const run = publish(release);
  expect(run.status, 'the script did not end well').toBe(0);
  // The comparison says on its error stream when a release is the older one:
  // that is news for the log, not an error.
  const reported = run.stderr.split(/\r?\n/).filter((line) => line && !/is older than the published/.test(line));
  expect(reported, 'the script reported an error').toEqual([]);
  return run;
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
    const { calls, dir } = publishOk({ kind: 'app', version: '0.1.1', existing: [], ...installer });

    expect(steps(calls)).toEqual([
      `release view ${MANIFEST_TAG}`, // no release for the shared manifest yet: there is nothing to compare with
      'release view app-v0.1.1', // the release of the tag does not exist...
      'release create app-v0.1.1', // ...and is made
      'release edit app-v0.1.1', // nothing older is in the way, so it may be "Latest"
      `release create ${MANIFEST_TAG}`, // and the shared manifest gets its release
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
    expect(withoutFiles(dir, calls[4])).toEqual([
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
    expect(files(dir, calls[4])).toEqual(['latest.json']);
  });

  it('puts the tag of a release it makes on the commit the run built from', () => {
    // Left to itself, gh puts a new tag on the main branch, whatever this run
    // built. A release made by hand from a branch would carry files from the
    // branch and a tag on something else.
    const { calls } = publishOk({ kind: 'app', version: '0.1.1', existing: [], sha: '9f2c4e7', ...installer });

    expect(calls[2].slice(-2)).toEqual(['--target', '9f2c4e7']);
    expect(calls[4].slice(-2)).toEqual(['--target', '9f2c4e7']);
  });

  it('moves the shared manifest on for a newer release', () => {
    const { calls, dir } = publishOk({
      kind: 'app',
      version: '0.1.2',
      existing: [MANIFEST_TAG],
      published: '0.1.1',
      ...installer,
    });

    expect(steps(calls)).toEqual([
      `release view ${MANIFEST_TAG}`,
      `release download ${MANIFEST_TAG}`, // the published manifest, 0.1.1
      'release view app-v0.1.2',
      'release create app-v0.1.2',
      'release edit app-v0.1.2',
      `release upload ${MANIFEST_TAG}`,
    ]);
    expect(withoutFiles(dir, calls[5])).toEqual(['release', 'upload', MANIFEST_TAG, '--clobber']);
    expect(files(dir, calls[5])).toEqual(['latest.json']);
  });

  it('publishes a pre-release as one, and offers it to nobody', () => {
    // 1.0.0-beta.1 is for those who go and get it. Installed copies read the
    // shared manifest, and it keeps naming the plain release.
    const { calls, dir } = publishOk({ kind: 'app', version: '1.0.0-beta.1', existing: [], ...installer });

    expect(steps(calls)).toEqual(['release view app-v1.0.0-beta.1', 'release create app-v1.0.0-beta.1']);
    expect(withoutFiles(dir, calls[1])).toEqual([
      'release',
      'create',
      'app-v1.0.0-beta.1',
      '--title',
      'A title',
      '--notes',
      'the notes',
      '--latest=false',
      '--prerelease',
      '--generate-notes',
    ]);
    // Not looked at, not fetched, not touched.
    expect(calls.some((call) => call.includes(MANIFEST_TAG))).toBe(false);
  });

  it('replaces the files when the release of the tag exists already', () => {
    const { calls, dir } = publishOk({
      kind: 'app',
      version: '0.1.2',
      existing: ['app-v0.1.2', MANIFEST_TAG],
      published: '0.1.2',
      ...installer,
    });

    expect(steps(calls)).toEqual([
      `release view ${MANIFEST_TAG}`,
      `release download ${MANIFEST_TAG}`,
      'release view app-v0.1.2',
      'release upload app-v0.1.2', // the same release again: the files are replaced
      'release edit app-v0.1.2',
      `release upload ${MANIFEST_TAG}`,
    ]);
    expect(files(dir, calls[3])).toEqual(['Ritsu_0.1.1_x64-setup.exe', 'Ritsu_0.1.1_x64-setup.exe.sig', 'latest.json']);
    expect(withoutFiles(dir, calls[3])).toEqual(['release', 'upload', 'app-v0.1.2', '--clobber']);
  });

  it('leaves the shared manifest and the Latest mark alone for a release older than the published one', () => {
    const { calls, dir } = publishOk({
      kind: 'app',
      version: '0.1.0',
      existing: [MANIFEST_TAG],
      published: '0.1.1',
      ...installer,
    });

    // The published manifest is there and is newer. The release of the tag
    // gets its files, and that is all.
    expect(steps(calls)).toEqual([
      `release view ${MANIFEST_TAG}`,
      `release download ${MANIFEST_TAG}`,
      'release view app-v0.1.0',
      'release create app-v0.1.0',
    ]);
    expect(files(dir, calls[3])).toEqual(['Ritsu_0.1.1_x64-setup.exe', 'Ritsu_0.1.1_x64-setup.exe.sig', 'latest.json']);
  });

  it('publishes nothing when the published manifest exists but cannot be fetched', () => {
    // That is not the same as "nothing published yet". Taken for it, a failed
    // download would let an older release through as though it were the first.
    const { status, stderr, calls } = publish({
      kind: 'app',
      version: '0.1.0',
      existing: [MANIFEST_TAG],
      published: '0.1.1',
      downloadable: false,
      ...installer,
    });

    expect(status).not.toBe(0);
    expect(stderr).toMatch(/release app-latest exists, but its manifest could not be fetched/);
    expect(steps(calls)).toEqual([`release view ${MANIFEST_TAG}`, `release download ${MANIFEST_TAG}`]);
  });

  it('stops at the first call to GitHub that fails', () => {
    const { status, stderr, calls } = publish({
      kind: 'app',
      version: '0.1.1',
      existing: [],
      failOn: 'release create app-v0.1.1',
      ...installer,
    });

    expect(status).not.toBe(0);
    expect(stderr).toMatch(/gh release create failed with exit code 1/);
    // Nothing after it: no "Latest" mark, and no release for the manifest.
    expect(steps(calls)).toEqual([`release view ${MANIFEST_TAG}`, 'release view app-v0.1.1', 'release create app-v0.1.1']);
  });

  it('publishes an extension release without a manifest, as one without a signed build is', () => {
    const { calls, dir } = publishOk({
      kind: 'extension',
      version: '0.1.1',
      existing: [],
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

  it('adds its files to an extension release that was made on GitHub, and takes "Latest" off it', () => {
    // That is how a release usually starts: it is made on GitHub, the tag is
    // made with it, and that starts the run. The release keeps its title and
    // notes. But a release made there is the latest one unless that is
    // unticked, and for the extension it must not be: "Latest" stays with
    // the app.
    const { calls, dir } = publishOk({
      kind: 'extension',
      version: '0.1.1',
      existing: ['ext-v0.1.1'],
      assets: ['ritsu-0.1.1-chrome.zip', 'ritsu-0.1.1-firefox.zip'],
      withManifest: false,
    });

    expect(steps(calls)).toEqual(['release view ext-v0.1.1', 'release upload ext-v0.1.1', 'release edit ext-v0.1.1']);
    expect(withoutFiles(dir, calls[1])).toEqual(['release', 'upload', 'ext-v0.1.1', '--clobber']);
    expect(files(dir, calls[1])).toEqual(['ritsu-0.1.1-chrome.zip', 'ritsu-0.1.1-firefox.zip']);
    expect(calls[2]).toEqual(['release', 'edit', 'ext-v0.1.1', '--latest=false']);
  });

  it('gives an extension release with a signed build its update manifest, the same way as the app', () => {
    const { calls, dir } = publishOk({
      kind: 'extension',
      version: '0.1.1',
      existing: [],
      assets: ['ritsu-0.1.1-chrome.zip', 'ritsu-0.1.1.xpi'],
      withManifest: true,
    });

    expect(steps(calls)).toEqual([
      `release view ${EXTENSION_MANIFEST_TAG}`,
      'release view ext-v0.1.1',
      'release create ext-v0.1.1',
      `release create ${EXTENSION_MANIFEST_TAG}`,
    ]);
    expect(files(dir, calls[2])).toEqual(['ritsu-0.1.1-chrome.zip', 'ritsu-0.1.1.xpi', 'updates.json']);
    expect(withoutFiles(dir, calls[3])).toEqual([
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
    expect(files(dir, calls[3])).toEqual(['updates.json']);
  });

  it('publishes nothing while a file is missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ritsu-publish-'));
    dirs.push(dir);
    const record = join(dir, 'calls.txt');
    const scenario = join(dir, 'scenario.json');
    writeFileSync(record, '');
    writeFileSync(scenario, JSON.stringify({ existing: [], published: null, failOn: null }));
    writeFileSync(join(dir, 'gh.ps1'), GH_STAND_IN);
    writeFileSync(
      join(dir, 'run.ps1'),
      [
        '$ErrorActionPreference = "Stop"',
        `. "${join(dir, 'gh.ps1')}"`,
        `& "${script}" -Kind app -Tag app-v0.1.1 -Repository someone/ritsu -Assets @("${join(dir, 'missing.exe')}")`,
      ].join('\n') + '\n',
    );

    const run = spawnSync('pwsh', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(dir, 'run.ps1')], {
      encoding: 'utf8',
      env: { ...process.env, GH_RECORD: record, GH_SCENARIO: scenario },
    });

    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/There is no file ".*missing\.exe" to publish/);
    expect(readFileSync(record, 'utf8')).toBe('');
  });
});
