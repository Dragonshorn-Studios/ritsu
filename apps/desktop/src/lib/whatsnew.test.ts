import { describe, expect, it } from 'vitest';

import {
  RELEASES,
  autoWhatsNewReleases,
  compareSemver,
  manualWhatsNewReleases,
  parseSemver,
  whatsNewOnStartup,
} from './whatsnew';

describe('whatsnew release notes and semver rules', () => {
  it('keeps RELEASES sorted strictly newest-first with unique valid versions', () => {
    expect(RELEASES.length).toBeGreaterThan(0);
    const seen = new Set<string>();
    for (let i = 0; i < RELEASES.length; i += 1) {
      const entry = RELEASES[i]!;
      expect(parseSemver(entry.version), entry.version).not.toBeNull();
      expect(seen.has(entry.version), `duplicate version ${entry.version}`).toBe(false);
      seen.add(entry.version);
      expect(entry.items.length, `version ${entry.version} has items`).toBeGreaterThan(0);
      if (i > 0) {
        const prev = RELEASES[i - 1]!;
        expect(compareSemver(prev.version, entry.version), `${prev.version} > ${entry.version}`).toBe(1);
      }
    }
  });

  it('compares semantic versions accurately', () => {
    expect(parseSemver('0.1.14')).toEqual([0, 1, 14]);
    expect(parseSemver('v1.2.3')).toEqual([1, 2, 3]);
    expect(parseSemver('invalid')).toBeNull();

    expect(compareSemver('0.1.15', '0.1.14')).toBe(1);
    expect(compareSemver('0.1.14', '0.1.14')).toBe(0);
    expect(compareSemver('0.1.9', '0.1.10')).toBe(-1);
    expect(compareSemver('0.2.0', '0.1.99')).toBe(1);
    expect(compareSemver('1.0.0', '0.9.9')).toBe(1);
    expect(compareSemver('bad', '0.1.14')).toBeNull();
  });

  it('skips fresh installs, dev builds, same-version launches, and downgrades', () => {
    expect(
      autoWhatsNewReleases(RELEASES, {
        currentVersion: '0.1.15',
        lastSeenVersion: '0.1.14',
        isDev: false,
        freshInstall: true,
      }),
    ).toEqual([]);

    expect(
      autoWhatsNewReleases(RELEASES, {
        currentVersion: '0.1.15',
        lastSeenVersion: '0.1.14',
        isDev: true,
        freshInstall: false,
      }),
    ).toEqual([]);

    expect(
      autoWhatsNewReleases(RELEASES, {
        currentVersion: '0.1.14',
        lastSeenVersion: '0.1.14',
        isDev: false,
        freshInstall: false,
      }),
    ).toEqual([]);

    expect(
      autoWhatsNewReleases(RELEASES, {
        currentVersion: '0.1.13',
        lastSeenVersion: '0.1.14',
        isDev: false,
        freshInstall: false,
      }),
    ).toEqual([]);
  });

  it('shows a cumulative list across skipped versions, and only current for pre-marker upgrades', () => {
    const skipped = autoWhatsNewReleases(RELEASES, {
      currentVersion: '0.1.15',
      lastSeenVersion: '0.1.12',
      isDev: false,
      freshInstall: false,
    });
    expect(skipped.map((r) => r.version)).toEqual(['0.1.15', '0.1.14', '0.1.13']);

    const fromPreMarker = autoWhatsNewReleases(RELEASES, {
      currentVersion: '0.1.15',
      lastSeenVersion: null,
      isDev: false,
      freshInstall: false,
    });
    expect(fromPreMarker.map((r) => r.version)).toEqual(['0.1.15']);
  });

  it('manual view hides future unreleased versions in installed builds and shows them in dev', () => {
    const installed = manualWhatsNewReleases(RELEASES, '0.1.14', false);
    expect(installed.map((r) => r.version)).toEqual(['0.1.14', '0.1.13', '0.1.12']);

    const dev = manualWhatsNewReleases(RELEASES, '0.1.14', true);
    expect(dev[0]?.version).toBe('0.1.16');
  });

  it('at a launch: an update opens what was missed, naming the version come from', () => {
    const decision = whatsNewOnStartup(RELEASES, { currentVersion: '0.1.15', lastSeenVersion: '0.1.12' }, { isDev: false, freshInstall: false });
    // Only what lies between the two versions: an entry newer than the installed 0.1.15 is not shown.
    expect(decision.releases.map((entry) => entry.version)).toEqual(['0.1.15', '0.1.14', '0.1.13']);
    expect(decision).toMatchObject({ open: true, previousVersion: '0.1.12', markSeen: false });
  });

  it('at a launch: up to date opens nothing and records nothing', () => {
    expect(
      whatsNewOnStartup(RELEASES, { currentVersion: '0.1.14', lastSeenVersion: '0.1.14' }, { isDev: false, freshInstall: false }),
    ).toEqual({ open: false, releases: [], previousVersion: null, markSeen: false });
  });

  it('at a launch: a brand-new install is recorded as seen, quietly', () => {
    expect(
      whatsNewOnStartup(RELEASES, { currentVersion: '0.1.15', lastSeenVersion: null }, { isDev: false, freshInstall: true }),
    ).toEqual({ open: false, releases: [], previousVersion: null, markSeen: true });
  });

  it('at a launch: a version from before anything was recorded shows the current one alone', () => {
    // The marker file did not exist in the version before: nothing to count back from.
    const decision = whatsNewOnStartup(
      RELEASES,
      { currentVersion: '0.1.15', lastSeenVersion: null },
      { isDev: false, freshInstall: false },
    );
    expect(decision).toEqual({
      open: true,
      releases: RELEASES.filter((entry) => entry.version === '0.1.15'),
      previousVersion: null,
      markSeen: false,
    });
  });

  it('at a launch: a development build opens nothing and records nothing, whatever else is true', () => {
    expect(
      whatsNewOnStartup(RELEASES, { currentVersion: '0.1.15', lastSeenVersion: '0.1.12' }, { isDev: true, freshInstall: false }),
    ).toEqual({ open: false, releases: [], previousVersion: null, markSeen: false });
    expect(
      whatsNewOnStartup(RELEASES, { currentVersion: '0.1.15', lastSeenVersion: null }, { isDev: true, freshInstall: true }),
    ).toEqual({ open: false, releases: [], previousVersion: null, markSeen: false });
  });
});
