/**
 * Looking a whole album up in MusicBrainz from a playlist's review: which of
 * a release's tracks each of the list's is, how the review is filled from
 * the release, and the steps of asking. Shared by the app's dialog and the
 * extension's popup; the app asks MusicBrainz, the browser asks nothing.
 */
import { loose } from './lookup';
import type { AlbumMatch, AlbumRelease, BatchTags, PlaylistEntry } from './index';
import { channelArtist, entryTrack } from './playlist';
import { isAvailable } from './format';

/** How far, in seconds, a video's length may be from the track's for the two to be the same recording. */
const NEAR = 5;
/** How far it may be when the title agrees in every other way. */
const NEARLY = 15;
/** What a pair of a video and a track must score to be placed: a track whose name is nearly the release's and within fifteen seconds of its length still makes it, and one whose length is farther than that does not, whatever the name. */
const PLACED = 10;
/** The most an album's name may be long, as the protocol says of what is asked for. */
const ALBUM_NAME_CHARS = 500;
/** The most a list may say of its own number of tracks. */
const ALBUM_TRACKS = 500;

/** The name of the track as the video's title says it: what comes after the last "01 - " in it, when it has one, as a list's titles often number their tracks; the whole title otherwise. A year before a dash is no number of a track. */
export function trackName(videoTitle: string): string {
  const numbers = /(?<!\d)\d{1,3}\s*[-\u2010-\u2014.]\s+/g;
  let end = -1;
  for (const found of videoTitle.matchAll(numbers)) {
    end = found.index! + found[0].length;
  }
  return end < 0 ? videoTitle : videoTitle.slice(end);
}

/** [`loose`](loose) of a track's name with the accents taken out as well, as a video's title often leaves them: "Lumiere" is "Lumière". */
export function folded(name: string): string {
  return loose(name.normalize('NFD').replace(/\p{M}/gu, ''));
}

/** Whether two texts differ in at most `most` characters, as "Numbers" and "Number" do. */
function near(a: string, b: string, most: number): boolean {
  // What both say alike at either end is none of their differences, and two
  // tracks of an album often share a long beginning.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) {
    start += 1;
  }
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const left = a.slice(start, endA);
  const right = b.slice(start, endB);
  if (Math.abs(left.length - right.length) > most) {
    return false;
  }
  let row = Array.from({ length: right.length + 1 }, (_, at) => at);
  for (let i = 1; i <= left.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= right.length; j += 1) {
      next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (left[i - 1] === right[j - 1] ? 0 : 1));
    }
    if (Math.min(...next) > most) {
      return false;
    }
    row = next;
  }
  return row[right.length]! <= most;
}

/**
 * How well the name a video gives a track and a release's title for it
 * agree. `0`: the same. `1`: the same with something said before it, as the
 * scene a soundtrack's track is in, or with the name cut short by the
 * video's title being too long; or spelled nearly the same. `2`: nothing in
 * common. A name that says more than the release's title does is another
 * take, as "(Violin)" says, and is not placed. Accents are no difference.
 */
export function nameGrade(name: string, title: string): 0 | 1 | 2 {
  return agree(folded(name), folded(title));
}

/** [`nameGrade`](nameGrade) of two names with everything two spellings differ in already taken out. */
function agree(wanted: string, said: string): 0 | 1 | 2 {
  if (wanted === '' || said === '') {
    return 2;
  }
  if (wanted === said) {
    return 0;
  }
  // Each is long enough to tell one track from another by it.
  if (wanted.length >= 6 && (said.startsWith(wanted) || said.endsWith(wanted))) {
    return 1;
  }
  // Too short for one to be part of the other, a name is nearly another only when it is long enough to tell.
  return wanted.length >= 8 && near(wanted, said, 2) ? 1 : 2;
}

/** How near a video's length is to the track's: `0` within 5 seconds, `1` within 15, `2` farther, `3` when either is not known. */
function lengthGrade(video: number | null, track: number | null): 0 | 1 | 2 | 3 {
  if (video === null || track === null) {
    return 3;
  }
  const distance = Math.abs(video - track);
  return distance <= NEAR ? 0 : distance <= NEARLY ? 1 : 2;
}

/** What a video and a track are worth as the same recording; 0 when their titles have nothing in common. */
function score(name: number, length: number): number {
  if (name === 2) {
    return 0;
  }
  // A length farther than that says it is another recording of the song, whatever the title.
  return (name === 0 ? 10 : 6) + [6, 3, -1, 2][length]!;
}

/**
 * Which of the release's tracks each of the list's entries is, by index into
 * the release's tracks, in the order the list has them; `null` for an entry
 * the release does not hold, or that cannot be had. A video's title names
 * the track, its length tells one recording of it from another, and a list
 * keeps its album's order, so each track is given to one entry at most, and
 * none is given to an entry that stands before one given an earlier track:
 * what is placed is the most pairs that can be, and among as many, the
 * pairs that score most.
 */
export function placeTracks(
  entries: readonly PlaylistEntry[],
  release: AlbumRelease,
): (number | null)[] {
  const wanted = entries.map((entry) => folded(trackName(entry.title)));
  const titles = release.tracks.map((track) => folded(track.title));
  const rows = entries.length;
  const columns = titles.length;
  const placed: (number | null)[] = entries.map(() => null);
  if (rows === 0 || columns === 0) {
    return placed;
  }
  // What a pair adds to a placement: this, and its score besides, so that a
  // placement with more pairs is always worth more. A pair scores 16 at the
  // most, so a list would have to be 62,500 entries long for the scores to
  // add up to one pair's worth.
  const PAIR = 1_000_000;
  // The best of the first i entries and the first j tracks, and whether the last of each is placed on the other.
  const best = new Float64Array((rows + 1) * (columns + 1));
  const took = new Uint8Array(rows * columns);
  for (let i = 1; i <= rows; i += 1) {
    const entry = entries[i - 1]!;
    for (let j = 1; j <= columns; j += 1) {
      const at = i * (columns + 1) + j;
      const without = Math.max(best[at - columns - 1]!, best[at - 1]!);
      if (isAvailable(entry)) {
        const points = score(agree(wanted[i - 1]!, titles[j - 1]!), lengthGrade(entry.durationSec, release.tracks[j - 1]!.lengthSec));
        if (points >= PLACED && best[at - columns - 2]! + PAIR + points > without) {
          best[at] = best[at - columns - 2]! + PAIR + points;
          took[(i - 1) * columns + j - 1] = 1;
          continue;
        }
      }
      best[at] = without;
    }
  }
  let i = rows;
  let j = columns;
  while (i > 0 && j > 0) {
    if (took[(i - 1) * columns + j - 1] === 1) {
      placed[i - 1] = j - 1;
      i -= 1;
      j -= 1;
    } else if (best[i * (columns + 1) + j - 1]! >= best[(i - 1) * (columns + 1) + j]!) {
      j -= 1;
    } else {
      i -= 1;
    }
  }
  return placed;
}

/** An artist the release is by: its own, and else the one its tracks most often name. It goes to the entries the release does not hold, and to its tracks that name none. */
function artistOfRelease(release: AlbumRelease): string {
  if (release.albumArtists) {
    return release.albumArtists;
  }
  const counts = new Map<string, number>();
  for (const track of release.tracks) {
    if (track.artists) {
      counts.set(track.artists, (counts.get(track.artists) ?? 0) + 1);
    }
  }
  return [...counts].sort(([, a], [, b]) => b - a)[0]?.[0] ?? '';
}

/**
 * The entries of a review without the cover of the album looked up, as they
 * were before: each file gets its video's thumbnail again. Nothing else
 * changes, the tracks a release filled least of all.
 */
export function withoutAlbumCover(entries: readonly PlaylistEntry[]): PlaylistEntry[] {
  return entries.map((entry) => {
    if (!entry.coverUrl) {
      return entry;
    }
    const again: PlaylistEntry = { ...entry };
    delete again.coverUrl;
    return again;
  });
}

/** An album's cover as a review shows it: a small picture of it, and where the whole of it is for a file. */
export interface AlbumCover {
  preview: string;
  url: string;
}

/** A release as it fills a review. */
export interface AlbumApplied {
  entries: PlaylistEntry[];
  batch: BatchTags;
  /** How many of the entries the release holds. */
  placed: number;
  /** The release's cover, where it has one to show; what the entries were given. */
  cover: AlbumCover | null;
}

/**
 * How many of the entries that can be had were not placed on the chosen
 * release. Entries that already cannot be had are not counted.
 */
export function unmatchedCount(entries: readonly PlaylistEntry[]): number {
  return entries.filter((entry) => isAvailable(entry) && entry.matched !== true).length;
}

/**
 * The review as a release fills it. An entry the release holds takes the
 * track's title, artists and place on the release, and is marked as matched;
 * the other entries keep their title and their number, and their artist unless
 * it is still the channel's name standing in for one, which becomes the artist
 * the release is by. The album, its artist, the year and the genre are the
 * release's, where it says them; the tracks are no longer numbered in order,
 * as each now has its own place; and the release's cover goes into every file
 * that can be had, in place of the videos' thumbnails, and of the cover of a
 * release chosen before. What was typed is replaced, as a chosen match
 * replaces a form's fields. A release that holds none of the entries
 * changes nothing: it is not the album.
 */
export function applyAlbum(
  entries: readonly PlaylistEntry[],
  batch: BatchTags,
  release: AlbumRelease,
): AlbumApplied {
  const placed = placeTracks(entries, release);
  const cover = release.cover && release.coverUrl ? { preview: release.cover, url: release.coverUrl } : null;
  if (placed.every((at) => at === null)) {
    return { entries: [...entries], batch, placed: 0, cover: null };
  }
  const by = artistOfRelease(release);
  const filled = entries.map((entry, index): PlaylistEntry => {
    const own = entryTrack(entry);
    const track = placed[index] === null ? null : release.tracks[placed[index]!];
    const again: PlaylistEntry = { ...entry };
    delete again.coverUrl;
    if (placed[index] !== null) {
      again.matched = true;
    } else {
      delete again.matched;
    }
    if (cover && isAvailable(entry)) {
      again.coverUrl = cover.url;
    }
    if (!track) {
      // The channel stood in for an artist; the release names one.
      const suggested = entry.channel ? channelArtist(entry.channel) : '';
      return {
        ...again,
        track: {
          ...own,
          artist: by && own.artist === suggested ? by : own.artist,
        },
      };
    }
    return {
      ...again,
      track: {
        ...own,
        title: track.title,
        artist: track.artists || by || own.artist,
        trackNumber: placed[index]! + 1,
      },
    };
  });
  return {
    entries: filled,
    batch: {
      album: release.title || batch.album,
      albumArtist: by || batch.albumArtist,
      year: release.year ?? batch.year,
      genre: release.genres[0] ?? batch.genre,
      numbered: false,
    },
    placed: placed.filter((at) => at !== null).length,
    cover,
  };
}

/** A release in a line: what kind it is, when it came out, and how many tracks it has. What the release does not say is left out. */
export function describeRelease(match: AlbumMatch): string {
  const KIND: Record<AlbumMatch['releaseType'], string> = { album: 'Album', ep: 'EP', single: 'Single', other: '' };
  return [
    KIND[match.releaseType],
    match.year === null ? '' : String(match.year),
    match.trackCount === null ? '' : match.trackCount === 1 ? '1 track' : `${match.trackCount} tracks`,
  ]
    .filter(Boolean)
    .join('  ·  ');
}

/** An album's name as it is asked for: trimmed, and no more of it than the protocol carries, a character written as a pair kept whole. */
export function albumName(title: string): string {
  return Array.from(title.trim()).slice(0, ALBUM_NAME_CHARS).join('');
}

/** How many tracks a list says of itself: the entries that can be had, and no more than the protocol carries. */
export function albumCount(entries: readonly PlaylistEntry[]): number {
  return Math.min(entries.filter(isAvailable).length, ALBUM_TRACKS);
}

/** Said when MusicBrainz holds no release with the words of the album's name. */
export const NO_ALBUM_FOUND =
  'MusicBrainz has no release with these words in its title. Try another spelling of the album\'s name.';

/** Said when the release chosen holds none of the list's tracks. */
export const NONE_ON_RELEASE = 'None of these tracks is on that release, so nothing was changed. Choose another release.';

/** Said when the app is too old to look an album up. */
export const ALBUM_TOO_OLD = 'This Ritsu is too old to look an album up in MusicBrainz. Update it.';

/** Said on each track left out of a download because the release did not hold it. */
export const UNMATCHED_SKIPPED = 'Not matched by MusicBrainz — will not be downloaded.';

/** Label of the option to leave tracks the release did not hold out of the download. */
export function describeSkipUnmatched(unmatched: number): string {
  return unmatched === 1
    ? 'Skip the 1 track not matched by MusicBrainz'
    : `Skip the ${unmatched} tracks not matched by MusicBrainz`;
}

/** Tooltip of the option to leave tracks the release did not hold out of the download. */
export function describeSkipUnmatchedHint(unmatched: number): string {
  return unmatched === 1
    ? 'Leave out of the download the track the release did not hold.'
    : 'Leave out of the download the tracks the release did not hold.';
}

/** How many tracks a chosen release placed, and how many tracks of the list can be had in all. */
export interface PlacedCount {
  on: number;
  of: number;
}

/** Label of the button that downloads a review: "Download all n", or "Download m" when unmatched tracks are left out. */
export function describeDownload(offered: number, available: number): string {
  return offered === available ? `Download all ${available}` : `Download ${offered}`;
}

/** What is said of a release once it has filled a review: how many of the tracks that can be had it holds, and what becomes of the rest. A release that holds none is said otherwise. */
export function describePlaced(on: number, of: number, skipUnmatched = false): string {
  if (on === of) {
    return of === 1 ? 'Its one track is filled from the release.' : `All ${of} tracks are filled from the release.`;
  }
  const filled = `${on} of ${of} tracks ${on === 1 ? 'is' : 'are'} filled from the release`;
  const oneLeft = on === of - 1;
  const rest = skipUnmatched
    ? oneLeft
      ? 'the other will not be downloaded.'
      : 'the others will not be downloaded.'
    : oneLeft
      ? 'the other keeps what it had.'
      : 'the others keep what they had.';
  return `${filled}; ${rest}`;
}

/** What a lookup is told once the release chosen has been applied to the review: what it placed, or that it holds none of the list and nothing was changed. */
export function releasePlaced(on: number, of: number): AlbumLookupAction {
  return on === 0
    ? { type: 'failed', current: true, of: 'release', failure: NONE_ON_RELEASE }
    : { type: 'placed', current: true, on, of };
}

/** What an album lookup shows and what it waits for. */
export interface AlbumLookupState {
  /** The releases MusicBrainz holds for the name, once it has answered. */
  matches: AlbumMatch[] | null;
  /** MusicBrainz is being asked. */
  looking: boolean;
  /** The release whose tracks are being asked for. */
  choosing: string | null;
  /** What the release chosen placed, once it has: how many of the entries, and of how many that can be had. */
  placed: PlacedCount | null;
  /** Why the last ask came to nothing, in words for the form. */
  failure: string | null;
}

/** An album lookup before anything was asked. */
export const ALBUM_UNASKED: AlbumLookupState = { matches: null, looking: false, choosing: null, placed: null, failure: null };

/** A step of an album lookup. `current` says whether the ask that has ended still is: one is current while the form still waits for its answer. */
export type AlbumLookupAction =
  /** The album's name, which the lookup goes by, has changed. */
  | { type: 'edited' }
  /** MusicBrainz has been asked for the releases. */
  | { type: 'asked' }
  /** A release, or a release group, has been given by the link to its page or by its id, and asked for. */
  | { type: 'linkAsked' }
  /** It has answered, with what it holds or with nothing. */
  | { type: 'found'; current: boolean; matches: AlbumMatch[] }
  /** MusicBrainz, or the cover archive, could not be had; or the release chosen holds none of the list; or the link given names no release. */
  | { type: 'failed'; current: boolean; of: 'search' | 'release' | 'link'; failure: string }
  /** A release has been chosen, and its tracks asked for. */
  | { type: 'chose'; releaseId: string }
  /** Its tracks have placed; the form takes them while the ask is current. */
  | { type: 'placed'; current: boolean; on: number; of: number }
  /** The releases are dismissed; the form goes on without them, and neither a release whose tracks were asked for nor a lookup asked for again is waited for. */
  | { type: 'dismissed' };

/**
 * The state of an album lookup after a step of it. Moving on from an ask, by
 * changing the album's name, is what ends the waiting for it: the form is not
 * held for an answer it will not use, however long that takes to come. An
 * answer the form no longer waits for changes nothing, its failure included.
 * The releases stay after the one chosen could not be had, or holds none of
 * the list, for another to be chosen; after one has placed they go, as the
 * form now holds it, and what it placed stays said. A release group given
 * by hand has its editions offered as a search's answers are.
 */
export function albumLookupReducer(state: AlbumLookupState, action: AlbumLookupAction): AlbumLookupState {
  switch (action.type) {
    case 'edited':
      // What was found was found for another name; what a release filled the form with it still.
      return { ...ALBUM_UNASKED, placed: state.placed };
    case 'asked':
      // Asked again, whatever release was being asked for before is not waited for.
      return { ...state, looking: true, choosing: null, failure: null };
    case 'linkAsked':
      // Asked for by hand; a release chosen before is waited for no longer.
      return { ...state, looking: true, choosing: null, failure: null };
    case 'found':
      if (!action.current) {
        return state;
      }
      return {
        ...state,
        looking: false,
        matches: action.matches,
        failure: action.matches.length > 0 ? null : NO_ALBUM_FOUND,
      };
    case 'failed': {
      if (!action.current) {
        return state;
      }
      // The releases stay after the one chosen could not be had, and after
      // what a link named could not, for another to be chosen. A failure ends
      // every wait, as a release given by hand is waited for by `looking`.
      if (action.of === 'release') {
        return { ...state, looking: false, choosing: null, failure: action.failure };
      }
      return { ...state, looking: false, matches: action.of === 'search' ? null : state.matches, failure: action.failure };
    }
    case 'chose':
      return { ...state, looking: false, choosing: action.releaseId, failure: null };
    case 'placed':
      if (!action.current) {
        return state;
      }
      return { ...state, looking: false, choosing: null, matches: null, failure: null, placed: { on: action.on, of: action.of } };
    case 'dismissed':
      // Nothing is waited for once the list is gone, a lookup asked for again included.
      return { ...state, looking: false, matches: null, choosing: null, failure: null };
  }
}
