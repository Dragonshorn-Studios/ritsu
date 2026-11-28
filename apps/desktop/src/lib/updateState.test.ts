import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import type { UpdateInfo } from './types';
import {
  AUTOMATIC_CHECK_DELAY,
  PROGRESS_EVENT,
  afterLook,
  checksOnItsOwn,
  isBusy,
  mayCheck,
  withProgress,
  type UpdateState,
} from './updateState';

const info: UpdateInfo = { version: '0.1.1', date: '2026-11-28', notes: null };

const here = dirname(fileURLToPath(import.meta.url));

const idle: UpdateState = { status: 'idle' };
const downloading: UpdateState = { status: 'downloading', received: 0, total: null };

describe('the download reports', () => {
  it('count up while the download runs', () => {
    expect(withProgress(downloading, { received: 100, total: 400 })).toEqual({
      status: 'downloading',
      received: 100,
      total: 400,
    });
    // Until the server has told the size, there is only a count.
    expect(withProgress(downloading, { received: 100, total: null })).toEqual({
      status: 'downloading',
      received: 100,
      total: null,
    });
  });

  it('end in installing once the whole size has arrived', () => {
    expect(withProgress(downloading, { received: 400, total: 400 })).toEqual({ status: 'installing' });
    expect(withProgress({ status: 'downloading', received: 0, total: 400 }, { received: 400, total: 400 })).toEqual({
      status: 'installing',
    });
  });

  it('are ignored when nothing is being downloaded', () => {
    const states: UpdateState[] = [idle, { status: 'available', info }, { status: 'failed', message: 'offline' }];
    for (const state of states) {
      expect(withProgress(state, { received: 400, total: 400 })).toBe(state);
    }
  });

  it('cannot pull the state back out of installing', () => {
    const installing: UpdateState = { status: 'installing' };
    expect(withProgress(installing, { received: 390, total: 400 })).toBe(installing);
  });
});

describe('looking for a newer version', () => {
  const states: UpdateState[] = [
    idle,
    { status: 'checking' },
    { status: 'current' },
    { status: 'available', info },
    downloading,
    { status: 'installing' },
    { status: 'failed', message: 'offline' },
  ];

  it('is never started over a download or an install', () => {
    for (const state of states) {
      const busy = state.status === 'checking' || state.status === 'downloading' || state.status === 'installing';
      expect(isBusy(state)).toBe(busy);
      expect(mayCheck(state, false)).toBe(!busy);
    }
  });

  it('on its own only happens while nothing has been looked for yet', () => {
    for (const state of states) {
      expect(mayCheck(state, true)).toBe(state.status === 'idle');
    }
  });
});

describe('once a look has answered', () => {
  it('a newer version is there to be installed, or there is nothing to say', () => {
    expect(afterLook(false, { info })).toEqual({ status: 'available', info });
    expect(afterLook(true, { info: null })).toEqual({ status: 'current' });
  });

  it('a failure is reported only to the one who asked for the look', () => {
    expect(afterLook(false, { message: 'offline' })).toEqual({ status: 'failed', message: 'offline' });
    // Ritsu looking on its own and not getting through is no news.
    expect(afterLook(true, { message: 'offline' })).toEqual({ status: 'idle' });
  });
});

describe('the look after start-up', () => {
  const ready = { checkForUpdates: true, development: false, firstRun: false };

  it('happens for an installed app that is set up, unless it is turned off', () => {
    expect(checksOnItsOwn(ready)).toBe(true);
    expect(checksOnItsOwn({ ...ready, checkForUpdates: false })).toBe(false);
  });

  it('never happens for a development build or a first run', () => {
    expect(checksOnItsOwn({ ...ready, development: true })).toBe(false);
    expect(checksOnItsOwn({ ...ready, firstRun: true })).toBe(false);
  });

  it('waits until start-up is out of the way', () => {
    expect(AUTOMATIC_CHECK_DELAY).toBeGreaterThan(0);
  });
});

describe('the agreement with the Rust half', () => {
  const updater = readFileSync(resolve(here, '../../src-tauri/src/updater.rs'), 'utf8');

  it('both name the progress event the same', () => {
    expect(updater).toMatch(new RegExp(`pub const PROGRESS_EVENT: &str = "${PROGRESS_EVENT}";`));
  });

  it('the report that ends the download carries the size, which is what the window waits for', () => {
    // `completed` in updater.rs fills the size in when the server never gave one.
    expect(updater).toMatch(/fn completed\(seen: DownloadProgress\) -> DownloadProgress/);
    expect(updater).toMatch(/total: Some\(size\)/);
  });
});

describe('the uninstall hook', () => {
  it('keeps every deletion behind the guard that spares an update', () => {
    // An update runs the uninstaller of the previous version with /UPDATE,
    // which sets $UpdateMode. Outside that guard the cleanup would take the
    // engine with it on every update. Only the shape of the file can be
    // checked here; the behaviour was checked by hand, with marker files.
    const hooks = readFileSync(resolve(here, '../../src-tauri/windows/hooks.nsh'), 'utf8');
    const lines = hooks.split(/\r?\n/);
    const guard = lines.findIndex((line) => line.includes('${If} $UpdateMode <> 1'));
    const end = lines.findIndex((line) => line.includes('${EndIf}'));
    expect(guard, 'the guard is there').toBeGreaterThanOrEqual(0);
    expect(end, 'the guard is closed').toBeGreaterThan(guard);

    const deletions = lines.flatMap((line, index) =>
      /^\s*(RMDir|DeleteRegKey)\b/.test(line) ? [{ index, line: line.trim() }] : [],
    );
    expect(deletions.length).toBeGreaterThan(0);
    for (const { index, line } of deletions) {
      expect(index, line).toBeGreaterThan(guard);
      expect(index, line).toBeLessThan(end);
    }
  });
});
