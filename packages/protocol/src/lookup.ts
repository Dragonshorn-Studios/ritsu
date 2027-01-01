/**
 * What looking a track up in MusicBrainz gives a form: how a match and its
 * album fill the tags, and how a match is put into words.
 */
import type { AlbumMatch, AlbumRelease, ReleaseDetails, TrackMatch, TrackMeta } from './index';

/** What is left of a title once everything two spellings of it differ in is taken out: case, spaces and punctuation. */
export function loose(title: string): string {
  return title.replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();
}

/**
 * Whether two titles are one title written two ways, as "Numb/Encore" and
 * "Numb / Encore" are. A title that says nothing is no title.
 */
export function sameTitle(a: string, b: string): boolean {
  const wanted = loose(a);
  return wanted !== '' && wanted === loose(b);
}

/**
 * The tags of a track as a match and its album give them. The artists, the
 * album, its artists, the year and the track number are the match's, and the
 * genre is the one most agreed on for the album. The title is the match's
 * where that is the same title written another way; one that says more than
 * the match's does, as a live take's venue, is kept.
 */
export function applied(track: TrackMeta, match: TrackMatch, details: ReleaseDetails): TrackMeta {
  return {
    title: sameTitle(track.title, match.title) ? match.title : track.title,
    artist: match.artists,
    album: match.album,
    // An album that names no artist of its own is the track's artists', as the app files it.
    albumArtist: details.albumArtists || match.artists,
    trackNumber: match.trackNumber,
    year: match.year,
    genre: details.genres[0] ?? track.genre,
  };
}

const KIND: Record<TrackMatch['releaseType'], string> = {
  album: 'Album',
  ep: 'EP',
  single: 'Single',
  other: '',
};

/**
 * A match in a line: its album, what kind of release that is, when it came
 * out, and where on it the track is. What the match does not say is left out.
 */
export function describeMatch(match: TrackMatch): string {
  const place =
    match.trackNumber === null
      ? ''
      : `track ${match.trackNumber}${match.trackCount === null ? '' : ` of ${match.trackCount}`}`;
  return [
    match.album,
    KIND[match.releaseType],
    match.year === null ? '' : String(match.year),
    place,
  ]
    .filter(Boolean)
    .join('  ·  ');
}

/** Said when the app is too old to look a track up. */
export const LOOKUP_TOO_OLD = 'This Ritsu is too old to look tracks up in MusicBrainz. Update it.';

/** Said when MusicBrainz holds nothing that fits what was asked. */
export const NOTHING_FOUND = 'MusicBrainz has nothing for this title. Try another spelling of it, or of the artist.';

/** What a lookup field shows and what it waits for. */
export interface LookupState {
  /** What MusicBrainz holds for the title and the artist, once it has answered. */
  matches: TrackMatch[] | null;
  /** A lookup is being waited for. */
  looking: boolean;
  /** The recording whose album is being asked for. */
  choosing: string | null;
  /** Why the last ask came to nothing, in words for the form. */
  failure: string | null;
  /** The editions of a release group given by its link or by an id, once they have come: one is chosen for its tracks. */
  editions: AlbumMatch[] | null;
  /** The release whose tracks are offered, once a release was given by its link or chosen from a group's editions. */
  release: AlbumRelease | null;
  /** A release given by its link, or one of a group's editions chosen, is being asked for. */
  opening: boolean;
}

/** A lookup field before anything was asked. */
export const UNASKED: LookupState = {
  matches: null,
  looking: false,
  choosing: null,
  failure: null,
  editions: null,
  release: null,
  opening: false,
};

/**
 * A step of a lookup. An ask is current while the form still waits for its
 * answer: the title and the artist it went by are unchanged, and no other ask
 * has taken its place. `current` says whether the ask that has ended still is.
 */
export type LookupAction =
  /** The title or the artist the lookup goes by has changed. */
  | { type: 'edited' }
  /** MusicBrainz has been asked. */
  | { type: 'asked' }
  /** MusicBrainz has answered, with what it holds or with nothing. */
  | { type: 'found'; current: boolean; matches: TrackMatch[] }
  /** MusicBrainz, or the cover archive for a chosen match's album, could not be had; or what a link named could not. */
  | { type: 'failed'; current: boolean; of: 'lookup' | 'album' | 'link'; failure: string }
  /** The link to a release, or an id, has been given, and asked for. */
  | { type: 'linkAsked' }
  /** A release group's editions have come. */
  | { type: 'editions'; current: boolean; editions: AlbumMatch[] }
  /** A release's tracks have come. */
  | { type: 'opened'; current: boolean; release: AlbumRelease }
  /** A match has been chosen, and its album asked for. */
  | { type: 'chose'; recordingId: string }
  /** The album of the chosen match has answered; the form takes the match while the ask is current. */
  | { type: 'taken'; current: boolean }
  /** The matches are dismissed, and every other list with them; the form goes on without them and waits for no answer more. */
  | { type: 'dismissed' };

/**
 * The state of a lookup field after a step of it. Moving on from an ask, by
 * changing the title or the artist, by choosing a match or by dismissing
 * what was found, is what ends the waiting for it: the form is not held for
 * an answer it will not use, however long that takes to come. An answer the
 * form no longer waits for changes nothing, its failure included.
 * A release given by hand takes the place of what was found for the title,
 * and goes the way the matches do once a track of it is taken.
 */
export function lookupReducer(state: LookupState, action: LookupAction): LookupState {
  switch (action.type) {
    case 'edited':
      // What was found was found for another title or artist.
      return UNASKED;
    case 'asked':
      // What a link brought is not what is found for the title now.
      return { ...state, looking: true, failure: null, editions: null, release: null };
    case 'linkAsked':
      // What was found for the title is not what the link names, nor is a
      // match whose album was being asked for.
      return { ...state, looking: false, choosing: null, matches: null, opening: true, failure: null };
    case 'found':
      if (!action.current) {
        return state;
      }
      return {
        ...state,
        looking: false,
        matches: action.matches,
        failure: action.matches.length > 0 ? null : NOTHING_FOUND,
      };
    case 'editions':
      if (!action.current) {
        return state;
      }
      return { ...state, opening: false, editions: action.editions, release: null, failure: null };
    case 'opened':
      if (!action.current) {
        return state;
      }
      return { ...state, opening: false, editions: null, release: action.release, failure: null };
    case 'failed': {
      if (!action.current) {
        return state;
      }
      // The matches stay after a chosen match's album could not be had, for
      // another to be chosen; the editions stay likewise for one of them.
      if (action.of === 'lookup') {
        return { ...state, looking: false, matches: null, failure: action.failure };
      }
      if (action.of === 'link') {
        return { ...state, opening: false, failure: action.failure };
      }
      return { ...state, choosing: null, failure: action.failure };
    }
    case 'chose':
      // A lookup still on its way would replace the list the match came from.
      return { ...state, looking: false, choosing: action.recordingId, failure: null, editions: null, release: null };
    case 'taken':
      if (!action.current) {
        return state;
      }
      // The list goes, as the form now holds the match.
      return { ...state, choosing: null, matches: null, release: null };
    case 'dismissed':
      // A match whose album is being asked for is one more list: nothing is
      // waited for, or the form would be left busy with nothing to dismiss.
      return { ...state, looking: false, opening: false, choosing: null, matches: null, editions: null, release: null };
  }
}
