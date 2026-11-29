// Runs scripts/publish-release.ps1 the way the release workflows do, with a
// stand-in for gh that writes down every call. That is the only way to test
// the publishing: on GitHub it runs for a real release and nowhere else.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
            $target = $Arguments[$at + 1]
            # Like gh: it will not write over a file that is there.
            if (Test-Path -LiteralPath $target) { $code = 1 } else { Copy-Item -LiteralPath $scenario.published -Destination $target }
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
  /** Tags of the releases that exist already. */
  existing: string[];
  /** The version the published manifest names already; left out when there is none. */
  published?: string;
  /** Whether the published manifest is handed out on download; it can fail. */
  downloadable?: boolean;
  /** The start of a call to gh that fails, when one does. */
  failOn?: string;
  /** The commit the run built from, as GitHub reports it in GITHUB_SHA; left out when not on GitHub. */
  sha?: string;
  /** Only set right where the release stands, as the workflows do before they build. */
  prepare?: boolean;
  /** The published manifest is not what it should be. */
  manifestCorrupt?: boolean;
  /** A `node` ahead of the real one on the PATH: one that fails, or one that says nothing. */
  node?: 'fails' | 'silent';
  assets: string[];
  withManifest: boolean;
}

// A manifest that reads as either kind, so that the stand-in's one published
// file serves the app's manifest and the extension's alike.
function manifestFor(_kind: 'app' | 'extension', version: string) {
  return { version, addons: { 'ritsu@dragonshorn.info': { updates: [{ version }] } } };
}

/** Runs the script once; returns its exit status, its output and the calls gh received. */
function publish(release: Release) {
  const dir = mkdtempSync(join(tmpdir(), 'ritsu-publish-'));
  dirs.push(dir);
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
    writeFileSync(publishedFile, release.manifestCorrupt ? 'this is not a manifest' : JSON.stringify(manifestFor(release.kind, release.published)));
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
  const tag = tagFor(release.kind, release.version);
  const call = release.prepare
    ? `& "${script}" -PrepareOnly -Kind ${release.kind} -Tag ${tag} -Repository someone/ritsu`
    : `& "${script}" -Kind ${release.kind} -Tag ${tag} -Repository someone/ritsu -Title "A title" -Notes "the notes" `
      + (release.withManifest ? `-Manifest "${join(dir, manifestName)}" ` : '')
      + `-Assets @(${assets.map((file) => `"${file}"`).join(', ')})`
      + (release.kind === 'app' ? ' -GenerateNotes' : '');
  writeFileSync(
    join(dir, 'run.ps1'),
    [
      '$ErrorActionPreference = "Stop"',
      `. "${join(dir, 'gh.ps1')}"`,
      call,
      // The way GitHub runs a step: `pwsh -command ". 'script.ps1'"`, with
      // this line appended to the script. It is this line that turned a
      // leftover failing exit code into a failed first step once, after an
      // expected "not found".
      'if ((Test-Path -LiteralPath variable:\\LASTEXITCODE)) { exit $LASTEXITCODE } else { exit 0 }',
    ].join('\n') + '\n',
  );

  // A `node` of the scenario's own, ahead of the real one on the PATH. On
  // Windows the variable may be spelled `Path`; the key that is already
  // there is the one to change.
  const bin = join(dir, 'bin');
  const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
  if (release.node) {
    const code = release.node === 'fails' ? 1 : 0;
    mkdirSync(bin);
    if (process.platform === 'win32') {
      writeFileSync(join(bin, 'node.cmd'), `@echo off\r\nexit /b ${code}\r\n`);
    } else {
      // These tests run on Linux too, in CI.
      writeFileSync(join(bin, 'node'), `#!/bin/sh\nexit ${code}\n`, { mode: 0o755 });
    }
  }
  const result = spawnSync('pwsh', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `. '${join(dir, 'run.ps1')}'`], {
    encoding: 'utf8',
    // GITHUB_SHA is what GitHub sets for a run; a scenario says whether it is there.
    env: {
      ...withoutGitHubSha,
      ...(release.sha ? { GITHUB_SHA: release.sha } : {}),
      ...(release.node ? { [pathKey]: `${bin}${process.platform === 'win32' ? ';' : ':'}${process.env[pathKey]}` } : {}),
      GH_RECORD: record,
      GH_SCENARIO: scenario,
    },
  });
  // Add-Content ends lines with a carriage return too, on Windows.
  const calls = readFileSync(record, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => line.split('\t'));
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, dir, calls };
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

/** What follows taking "Latest" off a release: the mark goes straight back to the app's newest plain release. */
const LATEST_BACK = [`release download ${MANIFEST_TAG}`, 'release edit app-v0.1.1'];

describe.skipIf(pwsh.status !== 0)('publishing a release', () => {
  const installer = { assets: ['Ritsu_0.1.1_x64-setup.exe', 'Ritsu_0.1.1_x64-setup.exe.sig'], withManifest: true };
  const installerFiles = ['Ritsu_0.1.1_x64-setup.exe', 'Ritsu_0.1.1_x64-setup.exe.sig', 'latest.json'];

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
    expect(files(dir, calls[2])).toEqual(installerFiles);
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

  it('adds its files to an app release that was made on GitHub, which keeps its title and notes', () => {
    // That is how a release usually starts: it is made on GitHub, the tag is
    // made with it, and that starts the run. It is not made anew.
    const { calls, dir } = publishOk({
      kind: 'app',
      version: '0.1.2',
      existing: ['app-v0.1.2', MANIFEST_TAG],
      published: '0.1.1',
      ...installer,
    });

    expect(steps(calls)).toEqual([
      `release view ${MANIFEST_TAG}`,
      `release download ${MANIFEST_TAG}`,
      'release view app-v0.1.2',
      'release upload app-v0.1.2', // added to, with the files replacing any older ones
      'release edit app-v0.1.2', // off "Latest" while it is not known to be the newest...
      ...LATEST_BACK, // ...with the mark back on the release that was the newest until now
      'release edit app-v0.1.2', // and onto this one once it is
      `release upload ${MANIFEST_TAG}`,
    ]);
    expect(files(dir, calls[3])).toEqual(installerFiles);
    expect(withoutFiles(dir, calls[3])).toEqual(['release', 'upload', 'app-v0.1.2', '--clobber']);
    expect(withoutFiles(dir, calls[4])).toEqual(['release', 'edit', 'app-v0.1.2', '--latest=false']);
    expect(withoutFiles(dir, calls[6])).toEqual(['release', 'edit', 'app-v0.1.1', '--latest']);
    expect(withoutFiles(dir, calls[7])).toEqual(['release', 'edit', 'app-v0.1.2', '--latest']);
  });

  it('keeps "Latest" on the same release when a run is repeated for the newest one', () => {
    // The same release again, for example after a failed attempt: the mark
    // comes off, goes back on the release the manifest names (this very one),
    // and stays there.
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
      'release upload app-v0.1.2',
      'release edit app-v0.1.2',
      `release download ${MANIFEST_TAG}`,
      'release edit app-v0.1.2',
      'release edit app-v0.1.2',
      `release upload ${MANIFEST_TAG}`,
    ]);
    expect(withoutFiles(dir, calls[4])).toEqual(['release', 'edit', 'app-v0.1.2', '--latest=false']);
    expect(withoutFiles(dir, calls[6])).toEqual(['release', 'edit', 'app-v0.1.2', '--latest']);
    expect(withoutFiles(dir, calls[7])).toEqual(['release', 'edit', 'app-v0.1.2', '--latest']);
  });

  it('leaves the shared manifest alone for an app release older than the published one, made on GitHub', () => {
    // GitHub made this older release the "Latest" one. It must not stay so.
    const { calls, dir } = publishOk({
      kind: 'app',
      version: '0.1.0',
      existing: ['app-v0.1.0', MANIFEST_TAG],
      published: '0.1.1',
      ...installer,
    });

    expect(steps(calls)).toEqual([
      `release view ${MANIFEST_TAG}`,
      `release download ${MANIFEST_TAG}`,
      'release view app-v0.1.0',
      'release upload app-v0.1.0', // its files are still added
      'release edit app-v0.1.0', // off "Latest"...
      ...LATEST_BACK, // ...and back on the newest plain release
    ]);
    expect(withoutFiles(dir, calls[4])).toEqual(['release', 'edit', 'app-v0.1.0', '--latest=false']);
  });

  it('does not fail an older release when the newest one can no longer be given back "Latest"', () => {
    // Its work is done by then. The newest plain release may have been
    // deleted since; that is said out loud, and is no reason to fail the run.
    const run = publish({
      kind: 'app',
      version: '0.1.0',
      existing: ['app-v0.1.0', MANIFEST_TAG],
      published: '0.1.1',
      failOn: 'release edit app-v0.1.1',
      ...installer,
    });

    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toMatch(/Could not give the 'Latest' mark back to app-v0\.1\.1/);
    expect(steps(run.calls).slice(-3)).toEqual([
      'release edit app-v0.1.0',
      `release download ${MANIFEST_TAG}`,
      'release edit app-v0.1.1',
    ]);
  });

  it('leaves the shared manifest alone for an older app release it has to make itself', () => {
    // Made with "Latest" off, so the newest plain release keeps the mark.
    const { calls, dir } = publishOk({
      kind: 'app',
      version: '0.1.0',
      existing: [MANIFEST_TAG],
      published: '0.1.1',
      ...installer,
    });

    expect(steps(calls)).toEqual([
      `release view ${MANIFEST_TAG}`,
      `release download ${MANIFEST_TAG}`,
      'release view app-v0.1.0',
      'release create app-v0.1.0',
    ]);
    expect(files(dir, calls[3])).toEqual(installerFiles);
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

  it('marks a pre-release made on GitHub as one, takes "Latest" off it, and offers it to nobody', () => {
    // A release made there is the latest one unless that is unticked, and is
    // not a pre-release unless that is ticked, whatever its version says.
    const { calls, dir } = publishOk({
      kind: 'app',
      version: '1.0.0-beta.1',
      existing: ['app-v1.0.0-beta.1', MANIFEST_TAG],
      published: '0.1.1',
      ...installer,
    });

    expect(steps(calls)).toEqual([
      'release view app-v1.0.0-beta.1',
      'release upload app-v1.0.0-beta.1',
      'release edit app-v1.0.0-beta.1',
      ...LATEST_BACK,
    ]);
    expect(files(dir, calls[1])).toEqual(installerFiles);
    expect(calls[2]).toEqual(['release', 'edit', 'app-v1.0.0-beta.1', '--prerelease', '--latest=false']);
    // The shared manifest is not touched: it is read, to know where "Latest" belongs, and not written.
    expect(calls.some((call) => call.includes('upload') && call.includes(MANIFEST_TAG))).toBe(false);
  });

  it('ends well after a lookup that found nothing, as a pre-release run does', () => {
    // The app's manifest release is there but cannot be read: the last
    // external command of this run fails, by design. The run must still end
    // with its own exit code, or GitHub's step reports that failure instead
    // (the way the first real release run failed).
    const { calls, stdout } = publishOk({
      kind: 'app',
      version: '1.0.0-beta.1',
      existing: ['app-v1.0.0-beta.1', MANIFEST_TAG],
      ...installer,
    });

    expect(steps(calls)).toEqual([
      'release view app-v1.0.0-beta.1',
      'release upload app-v1.0.0-beta.1',
      'release edit app-v1.0.0-beta.1',
      `release download ${MANIFEST_TAG}`,
      `release view ${MANIFEST_TAG}`,
    ]);
    expect(stdout).toMatch(/could not be fetched/);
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

  it('adds its files to an extension release that was made on GitHub, and keeps "Latest" with the app', () => {
    // The release keeps its title and notes. But a release made there is the
    // latest one unless that is unticked, and for the extension it must not
    // be: "Latest" goes straight back to the app's newest plain release.
    const { calls, dir } = publishOk({
      kind: 'extension',
      version: '0.1.1',
      existing: ['ext-v0.1.1', MANIFEST_TAG],
      published: '0.1.1',
      assets: ['ritsu-0.1.1-chrome.zip', 'ritsu-0.1.1-firefox.zip'],
      withManifest: false,
    });

    expect(steps(calls)).toEqual([
      'release view ext-v0.1.1',
      'release upload ext-v0.1.1',
      'release edit ext-v0.1.1',
      ...LATEST_BACK,
    ]);
    expect(withoutFiles(dir, calls[1])).toEqual(['release', 'upload', 'ext-v0.1.1', '--clobber']);
    expect(files(dir, calls[1])).toEqual(['ritsu-0.1.1-chrome.zip', 'ritsu-0.1.1-firefox.zip']);
    expect(calls[2]).toEqual(['release', 'edit', 'ext-v0.1.1', '--latest=false']);
    expect(calls[4]).toEqual(['release', 'edit', 'app-v0.1.1', '--latest']);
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

  it('adds a signed build to an extension release that was made on GitHub, with its update manifest', () => {
    const { calls, dir } = publishOk({
      kind: 'extension',
      version: '0.1.1',
      existing: ['ext-v0.1.1'],
      assets: ['ritsu-0.1.1-chrome.zip', 'ritsu-0.1.1.xpi'],
      withManifest: true,
    });

    expect(steps(calls)).toEqual([
      `release view ${EXTENSION_MANIFEST_TAG}`, // nothing published yet
      'release view ext-v0.1.1',
      'release upload ext-v0.1.1', // the zips, the signed build and the manifest
      'release edit ext-v0.1.1', // off "Latest"
      `release download ${MANIFEST_TAG}`, // nothing of the app published yet, so nothing to give the mark back to
      `release view ${MANIFEST_TAG}`,
      `release create ${EXTENSION_MANIFEST_TAG}`,
    ]);
    expect(files(dir, calls[2])).toEqual(['ritsu-0.1.1-chrome.zip', 'ritsu-0.1.1.xpi', 'updates.json']);
    expect(files(dir, calls[6])).toEqual(['updates.json']);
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
        'if ((Test-Path -LiteralPath variable:\\LASTEXITCODE)) { exit $LASTEXITCODE } else { exit 0 }',
      ].join('\n') + '\n',
    );

    const run = spawnSync('pwsh', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `. '${join(dir, 'run.ps1')}'`], {
      encoding: 'utf8',
      env: { ...withoutGitHubSha, GH_RECORD: record, GH_SCENARIO: scenario },
    });

    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/There is no file ".*missing\.exe" to publish/);
    expect(readFileSync(record, 'utf8')).toBe('');
  });
});

describe.skipIf(pwsh.status !== 0)('setting right where a release stands, before anything is built', () => {
  // The workflows run this first thing. A release made on GitHub is the
  // "Latest" one by default, and nothing that fails later may leave it so;
  // nor may anything leave the repository without a "Latest" release.
  const none = { assets: [], withManifest: false };

  it('takes "Latest" off a release made on GitHub, and puts it back on the app\'s newest plain release', () => {
    const app = publishOk({
      prepare: true,
      kind: 'app',
      version: '0.1.2',
      existing: ['app-v0.1.2', MANIFEST_TAG],
      published: '0.1.1',
      ...none,
    });
    expect(app.calls).toEqual([
      ['release', 'view', 'app-v0.1.2'],
      ['release', 'edit', 'app-v0.1.2', '--latest=false'],
      ['release', 'download', MANIFEST_TAG, '--pattern', 'latest.json', '--output', expect.any(String)],
      ['release', 'edit', 'app-v0.1.1', '--latest'],
    ]);

    const extension = publishOk({
      prepare: true,
      kind: 'extension',
      version: '0.1.1',
      existing: ['ext-v0.1.1', MANIFEST_TAG],
      published: '0.1.1',
      ...none,
    });
    expect(extension.calls).toEqual([
      ['release', 'view', 'ext-v0.1.1'],
      ['release', 'edit', 'ext-v0.1.1', '--latest=false'],
      ['release', 'download', MANIFEST_TAG, '--pattern', 'latest.json', '--output', expect.any(String)],
      ['release', 'edit', 'app-v0.1.1', '--latest'],
    ]);
  });

  it('marks a pre-release made on GitHub as one', () => {
    const { calls } = publishOk({
      prepare: true,
      kind: 'extension',
      version: '1.0.0-beta.1',
      existing: ['ext-v1.0.0-beta.1', MANIFEST_TAG],
      published: '0.1.1',
      ...none,
    });

    expect(calls).toEqual([
      ['release', 'view', 'ext-v1.0.0-beta.1'],
      ['release', 'edit', 'ext-v1.0.0-beta.1', '--prerelease', '--latest=false'],
      ['release', 'download', MANIFEST_TAG, '--pattern', 'latest.json', '--output', expect.any(String)],
      ['release', 'edit', 'app-v0.1.1', '--latest'],
    ]);
  });

  it('before the app has any release, only takes the mark off, and says nothing', () => {
    // The download finds no manifest release, and there is none: that is
    // looked at once, to tell it from a manifest that cannot be read.
    const { calls, stdout } = publishOk({
      prepare: true,
      kind: 'extension',
      version: '0.1.1',
      existing: ['ext-v0.1.1'],
      ...none,
    });

    expect(steps(calls)).toEqual([
      'release view ext-v0.1.1',
      'release edit ext-v0.1.1',
      `release download ${MANIFEST_TAG}`,
      `release view ${MANIFEST_TAG}`,
    ]);
    expect(stdout).not.toMatch(/could not be fetched/);
  });

  it('does nothing when there is no release yet, and touches nothing else', () => {
    const { calls } = publishOk({ prepare: true, kind: 'app', version: '0.1.1', existing: [MANIFEST_TAG], ...none });

    expect(calls).toEqual([['release', 'view', 'app-v0.1.1']]);
  });

  it('says so when the app has a manifest release but it cannot be read', () => {
    // Then it is not known where "Latest" belongs. That is worth a line in
    // the log; the app not being released at all is not.
    const { calls, stdout } = publishOk({
      prepare: true,
      kind: 'extension',
      version: '0.1.1',
      existing: ['ext-v0.1.1', MANIFEST_TAG],
      ...none,
    });

    expect(steps(calls)).toEqual(['release view ext-v0.1.1', 'release edit ext-v0.1.1', `release download ${MANIFEST_TAG}`, `release view ${MANIFEST_TAG}`]);
    expect(stdout).toMatch(/exists, but the app's manifest could not be fetched/);
  });

  it('says so when the app\'s manifest is not what it should be, and does not fail', () => {
    // The files of the release may already be out by then; a broken manifest
    // is no reason to fail the run.
    const { calls, stdout } = publishOk({
      prepare: true,
      kind: 'extension',
      version: '0.1.1',
      existing: ['ext-v0.1.1', MANIFEST_TAG],
      published: '0.1.1',
      manifestCorrupt: true,
      ...none,
    });

    expect(steps(calls)).toEqual(['release view ext-v0.1.1', 'release edit ext-v0.1.1', `release download ${MANIFEST_TAG}`]);
    expect(stdout).toMatch(/does not name a version/);
  });

  it('stops when it cannot learn where the app keeps its manifest', () => {
    // The one failure here that is not talked over: without that name the
    // script cannot say where "Latest" belongs, now or at the end of the run.
    const fails = publish({ prepare: true, kind: 'extension', version: '0.1.1', existing: ['ext-v0.1.1'], node: 'fails', ...none });

    expect(fails.status).not.toBe(0);
    expect(fails.stderr).toMatch(/Could not learn which release holds the app's shared manifest/);
    expect(steps(fails.calls)).toEqual(['release view ext-v0.1.1', 'release edit ext-v0.1.1']);

    // A command that ends well but says nothing is no answer either.
    const silent = publish({ prepare: true, kind: 'extension', version: '0.1.1', existing: ['ext-v0.1.1'], node: 'silent', ...none });

    expect(silent.status).not.toBe(0);
    expect(silent.stderr).toMatch(/Could not learn which release holds the app's shared manifest/);
    expect(steps(silent.calls)).toEqual(['release view ext-v0.1.1', 'release edit ext-v0.1.1']);
  });

  it('stops a publish too when it cannot learn which release holds the shared manifest', () => {
    // Before anything is asked of GitHub: without that name the run could
    // not tell an older release from a newer one.
    const { status, stderr, calls } = publish({ kind: 'extension', version: '0.1.1', existing: [], node: 'fails', ...none });

    expect(status).not.toBe(0);
    expect(stderr).toMatch(/Could not learn which release holds the shared manifest\./);
    expect(calls).toEqual([]);
  });
});
