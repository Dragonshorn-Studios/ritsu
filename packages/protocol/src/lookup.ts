/**
 * What looking a track up in MusicBrainz gives a form: how a match and its
 * album fill the tags, and how a match is put into words.
 */
import type { ReleaseDetails, TrackMatch, TrackMeta } from './index';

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
}

/** A lookup field before anything was asked. */
export const UNASKED: LookupState = { matches: null, looking: false, choosing: null, failure: null };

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
  /** MusicBrainz, or the cover archive for a chosen match's album, could not be had. */
  | { type: 'failed'; current: boolean; of: 'lookup' | 'album'; failure: string }
  /** A match has been chosen, and its album asked for. */
  | { type: 'chose'; recordingId: string }
  /** The album of the chosen match has answered; the form takes the match while the ask is current. */
  | { type: 'taken'; current: boolean }
  /** The matches are dismissed; the form goes on without them. */
  | { type: 'dismissed' };

/**
 * The state of a lookup field after a step of it. Moving on from an ask, by
 * changing the title or the artist or by choosing a match, is what ends the
 * waiting for it: the form is not held for an answer it will not use, however
 * long that takes to come. An answer the form no longer waits for changes
 * nothing, its failure included.
 */
export function lookupReducer(state: LookupState, action: LookupAction): LookupState {
  switch (action.type) {
    case 'edited':
      // What was found was found for another title or artist.
      return UNASKED;
    case 'asked':
      return { ...state, looking: true, failure: null };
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
    case 'failed': {
      if (!action.current) {
        return state;
      }
      // The matches stay after a chosen match's album could not be had, for
      // another to be chosen.
      return action.of === 'lookup'
        ? { ...state, looking: false, matches: null, failure: action.failure }
        : { ...state, choosing: null, failure: action.failure };
    }
    case 'chose':
      // A lookup still on its way would replace the list the match came from.
      return { ...state, looking: false, choosing: action.recordingId, failure: null };
    case 'taken':
      if (!action.current) {
        return state;
      }
      // The list goes, as the form now holds the match.
      return { ...state, choosing: null, matches: null };
    case 'dismissed':
      return { ...state, matches: null };
  }
}
