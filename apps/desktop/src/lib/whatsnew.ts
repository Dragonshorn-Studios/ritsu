/**
 * Curated in-app release notes and semver helpers for the "What's new" modal.
 *
 * Add a new entry at the top of `RELEASES` when preparing a release so users
 * who skipped one or more versions see a short, cumulative summary of
 * everything they missed since their previous version.
 */

export type ReleaseNoteKind = 'new' | 'improved' | 'fixed';

export interface ReleaseNoteItem {
  kind: ReleaseNoteKind;
  title: string;
  detail?: string;
}

export interface WhatsNewRelease {
  version: string;
  date: string | null;
  summary?: string;
  items: readonly ReleaseNoteItem[];
}

export const RELEASES: readonly WhatsNewRelease[] = [
  {
    version: '0.1.16',
    date: '2027-01-01',
    summary: 'Albums found on MusicBrainz by artist or by link, and a first YouTube link that no longer waits.',
    items: [
      {
        kind: 'new',
        title: 'Name a release on MusicBrainz by its link',
        detail:
          'Paste the link to a release, a release group or just an id when the search misses: the playlist review fills its tracks from it, and the add form lists them for the one this video is.',
      },
      {
        kind: 'improved',
        title: 'Album lookups ask by the artist',
        detail:
          'Where the review names an album artist, MusicBrainz is asked for the album by that artist first, so a common album title finds the right release.',
      },
      {
        kind: 'fixed',
        title: 'The first YouTube link no longer waits for the PO Token server',
        detail:
          'The built-in server starts with Ritsu and whenever the setting is turned on, and a slow start is given a minute instead of twenty seconds.',
      },
      {
        kind: 'fixed',
        title: 'A Firefox profile without cookies is no longer the default',
        detail:
          'A profile that was never opened is not picked for YouTube cookies any more, and Test setup says so when the chosen one holds none.',
      },
      {
        kind: 'fixed',
        title: 'Dismissing a lookup frees the form',
        detail:
          'A list dismissed on MusicBrainz while its answer is still on its way no longer leaves the form busy, and long lists of editions scroll.',
      },
    ],
  },
  {
    version: '0.1.15',
    date: '2026-12-27',
    summary: 'Better tools for reliable YouTube downloads, a guided setup wizard, and in-app release notes.',
    items: [
      {
        kind: 'new',
        title: 'YouTube setup wizard & PO Token generator',
        detail:
          'Run the built-in bgutil Node server managed by Ritsu, or connect an external Docker/local server, with one-click YouTube verification.',
      },
      {
        kind: 'new',
        title: 'Browser cookies & cookies.txt support',
        detail:
          'Pick a detected Firefox profile (works while Firefox is open) or a cookies.txt file so YouTube bot checks stop blocking albums.',
      },
      {
        kind: 'new',
        title: 'YouTube slow mode',
        detail:
          'Adds a 10–25 second jittered pause between consecutive YouTube tracks and spaces out lookups, with a live countdown in the queue and instant cancel.',
      },
      {
        kind: 'new',
        title: "Automatic JavaScript runtime detection",
        detail:
          'Ritsu passes your installed Deno or Node.js runtime to yt-dlp on YouTube automatically.',
      },
      {
        kind: 'new',
        title: '"What\'s new" dialog after updates',
        detail:
          'Shows a concise summary of what changed since your last version — and you can reopen it anytime under Settings → About.',
      },
    ],
  },
  {
    version: '0.1.14',
    date: '2026-12-26',
    summary: 'Skip unmatched tracks when tagging albums from MusicBrainz.',
    items: [
      {
        kind: 'new',
        title: 'Skip tracks not matched by MusicBrainz',
        detail:
          'Leave unmatched videos out of an album download right from the review, with the choice preserved across release switches, artwork toggles, and Just this video.',
      },
    ],
  },
  {
    version: '0.1.13',
    date: '2026-12-24',
    summary: 'MusicBrainz album lookups and SoundCloud refinements.',
    items: [
      {
        kind: 'improved',
        title: 'Clearer SoundCloud set & cover handling',
        detail:
          'Better handling of SoundCloud Go+ previews, uploader-avatar filtering, and album cover lookups from the Cover Art Archive.',
      },
    ],
  },
  {
    version: '0.1.12',
    date: '2026-12-23',
    summary: 'SoundCloud downloads and grouped albums in the queue.',
    items: [
      {
        kind: 'new',
        title: 'SoundCloud tracks and sets',
        detail:
          'Send single tracks or full sets from SoundCloud with the browser extension or by pasting a link.',
      },
      {
        kind: 'new',
        title: 'Albums grouped in the queue',
        detail:
          'Tracks queued together appear under one collapsible album header with a shared progress bar, Try again, and Cancel.',
      },
    ],
  },
];

/** Parses a strict `X.Y.Z` version into `[major, minor, patch]`, or `null`. */
export function parseSemver(version: string): [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  if (!match) {
    return null;
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Compares two semver strings: `-1` if `a < b`, `0` if equal, `1` if `a > b`, or `null` if either is invalid. */
export function compareSemver(a: string, b: string): -1 | 0 | 1 | null {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (!left || !right) {
    return null;
  }
  for (let i = 0; i < 3; i += 1) {
    const l = left[i]!;
    const r = right[i]!;
    if (l !== r) {
      return l < r ? -1 : 1;
    }
  }
  return 0;
}

/**
 * Releases to show automatically on startup after an update, newest first.
 * Returns an empty list for fresh installs, dev builds, downgrades, or when
 * already up to date.
 */
export function autoWhatsNewReleases(
  releases: readonly WhatsNewRelease[],
  options: {
    currentVersion: string;
    lastSeenVersion: string | null;
    isDev: boolean;
    freshInstall: boolean;
  },
): WhatsNewRelease[] {
  if (options.isDev || options.freshInstall) {
    return [];
  }
  if (options.lastSeenVersion === null) {
    // Upgraded from a build predating the last-seen-version marker: show only
    // the entry matching the current version (if curated notes exist for it).
    return releases.filter((entry) => compareSemver(entry.version, options.currentVersion) === 0);
  }
  const vsCurrent = compareSemver(options.currentVersion, options.lastSeenVersion);
  if (vsCurrent !== 1) {
    return [];
  }
  return releases.filter((entry) => {
    const aboveSeen = compareSemver(entry.version, options.lastSeenVersion!);
    const atMostCurrent = compareSemver(entry.version, options.currentVersion);
    return aboveSeen === 1 && (atMostCurrent === -1 || atMostCurrent === 0);
  });
}

/** What the first moments of a launch do about "What's new". */
export interface WhatsNewDecision {
  /** Whether the dialog opens by itself. */
  open: boolean;
  releases: WhatsNewRelease[];
  /** The version the user had before, when it opens by itself after an update. */
  previousVersion: string | null;
  /** Whether the current version is recorded as seen with nothing shown: a brand-new install. */
  markSeen: boolean;
}

/**
 * Decides, as a launch begins, whether "What's new" opens by itself: with
 * every release missed since the last one seen. A brand-new install is
 * recorded as up to date quietly. A development build opens nothing and
 * records nothing.
 */
export function whatsNewOnStartup(
  releases: readonly WhatsNewRelease[],
  status: { currentVersion: string; lastSeenVersion: string | null },
  options: { isDev: boolean; freshInstall: boolean },
): WhatsNewDecision {
  const missed = autoWhatsNewReleases(releases, { ...status, ...options });
  return {
    open: missed.length > 0,
    releases: missed,
    previousVersion: missed.length > 0 ? status.lastSeenVersion : null,
    markSeen: missed.length === 0 && options.freshInstall && !options.isDev,
  };
}

/**
 * Releases to show when the user opens "What's new" manually from Settings → About.
 * Shows up to `limit` recent releases at or below `currentVersion` (plus the
 * upcoming unreleased entry when running a development build).
 */
export function manualWhatsNewReleases(
  releases: readonly WhatsNewRelease[],
  currentVersion: string,
  isDev: boolean,
  limit = 5,
): WhatsNewRelease[] {
  return releases
    .filter((entry) => {
      if (isDev) {
        return true;
      }
      const cmp = compareSemver(entry.version, currentVersion);
      return cmp === -1 || cmp === 0;
    })
    .slice(0, limit);
}
