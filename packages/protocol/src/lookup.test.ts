import { describe, expect, it } from 'vitest';

import type { ReleaseDetails, TrackMatch, TrackMeta } from './index';
import {
  applied,
  describeMatch,
  lookupReducer,
  NOTHING_FOUND,
  sameTitle,
  UNASKED,
} from './lookup';

/** What the form has before a lookup: the video's title and artist, and nothing else. */
const blank: TrackMeta = {
  title: 'Numb/Encore',
  artist: 'Linkin Park; Jay-Z',
  album: '',
  albumArtist: '',
  trackNumber: null,
  year: null,
  genre: '',
};

/** A match as the app sends it: the studio recording on its EP. */
const match: TrackMatch = {
  recordingId: 'daccb724-8023-432a-854c-e0accb6c8678',
  title: 'Numb / Encore',
  artists: 'Jay-Z; Linkin Park',
  disambiguation: 'explicit',
  album: 'MTV Ultimate Mash-Ups Presents: Collision Course',
  year: 2004,
  trackNumber: 4,
  trackCount: 7,
  releaseType: 'ep',
  country: 'US',
  releaseId: '75886e2f-929f-4490-b1b1-bcf6ceec5714',
  releaseGroupId: '8ef859e3-feb2-4dd1-93da-22b91280d768',
  lengthSec: 205,
  score: 81,
};

const details: ReleaseDetails = {
  albumArtists: 'Jay-Z; Linkin Park',
  genres: ['Nu metal', 'Rock'],
  cover: null,
  coverUrl: null,
};

describe('a match fills the tags from itself and its album', () => {
  it('takes the artists, album, year and track number from the match, and the genre most agreed on', () => {
    expect(applied(blank, match, details)).toEqual({
      title: 'Numb / Encore',
      artist: 'Jay-Z; Linkin Park',
      albumArtist: 'Jay-Z; Linkin Park',
      album: 'MTV Ultimate Mash-Ups Presents: Collision Course',
      trackNumber: 4,
      year: 2004,
      genre: 'Nu metal',
    });
  });

  it("keeps a title that says more than the match's does, and takes one that is the same title written another way", () => {
    // Where the video was recorded is something the match's title does not say.
    expect(applied({ ...blank, title: 'Numb/Encore (Live at Wembley)' }, match, details).title).toBe(
      'Numb/Encore (Live at Wembley)',
    );
    expect(applied({ ...blank, title: ' numb  encore ' }, match, details).title).toBe('Numb / Encore');
  });

  it("leaves the genre to the track when the album names none, and gives the album the track's artists", () => {
    const silent: ReleaseDetails = { albumArtists: '', genres: [], cover: null, coverUrl: null };
    expect(applied({ ...blank, genre: 'Rock' }, match, silent)).toMatchObject({
      genre: 'Rock',
      albumArtist: 'Jay-Z; Linkin Park',
    });
  });
});

describe('a match in words', () => {
  it('names its album, what kind of release it is, when it came out and where the track is on it', () => {
    expect(describeMatch(match)).toBe('MTV Ultimate Mash-Ups Presents: Collision Course  ·  EP  ·  2004  ·  track 4 of 7');
    expect(describeMatch({ ...match, trackCount: null })).toBe(
      'MTV Ultimate Mash-Ups Presents: Collision Course  ·  EP  ·  2004  ·  track 4',
    );
  });

  it('leaves out what the match does not say', () => {
    expect(describeMatch({ ...match, releaseType: 'other', year: null, trackNumber: null })).toBe(
      'MTV Ultimate Mash-Ups Presents: Collision Course',
    );
    expect(describeMatch({ ...match, album: '', releaseType: 'album', year: null, trackNumber: null })).toBe('Album');
  });
});

describe('two spellings of one title', () => {
  it('are told apart from two titles', () => {
    expect(sameTitle('Numb/Encore', 'Numb / Encore')).toBe(true);
    expect(sameTitle(' numb  encore ', 'NUMB ENCORE')).toBe(true);
    expect(sameTitle('Numb', 'Numb/Encore')).toBe(false);
    expect(sameTitle('Encore', 'Numb/Encore')).toBe(false);
    // A title that says nothing is no title.
    expect(sameTitle('---', '')).toBe(false);
    expect(sameTitle('', '')).toBe(false);
  });
});

describe('what is said of a lookup that found nothing', () => {
  it('says so and says what to do', () => {
    expect(NOTHING_FOUND).toContain('MusicBrainz');
    expect(NOTHING_FOUND).toContain('Try another spelling');
  });
});

describe('what a form waits for', () => {
  const asked = lookupReducer(UNASKED, { type: 'asked' });
  const busy = 'MusicBrainz did not answer in time. Try again.';

  it('waits for a lookup until it answers, and then shows what was found', () => {
    expect(asked.looking).toBe(true);
    expect(lookupReducer(asked, { type: 'found', current: true, matches: [match] })).toEqual({
      ...UNASKED,
      matches: [match],
    });
    expect(lookupReducer(asked, { type: 'found', current: true, matches: [] })).toEqual({
      ...UNASKED,
      matches: [],
      failure: NOTHING_FOUND,
    });
  });

  it('stops waiting for a lookup once the title or the artist has changed, and shows nothing of its answer', () => {
    // The title is corrected while the answer is on its way: the form is not
    // held for it, however long it takes, and it is for another title.
    const moved = lookupReducer(asked, { type: 'edited' });
    expect(moved).toEqual(UNASKED);
    expect(lookupReducer(moved, { type: 'found', current: false, matches: [match] })).toBe(moved);
    expect(lookupReducer(moved, { type: 'failed', current: false, of: 'lookup', failure: busy })).toBe(moved);
  });

  it('says nothing of why an ask it has moved on from failed', () => {
    // A match was chosen, and then the title changed while its album was asked for.
    const moved = lookupReducer({ ...UNASKED, choosing: match.recordingId }, { type: 'edited' });
    expect(moved).toEqual(UNASKED);
    expect(lookupReducer(moved, { type: 'failed', current: false, of: 'album', failure: busy })).toBe(moved);
    expect(lookupReducer(moved, { type: 'taken', current: false })).toBe(moved);
  });

  it('stops waiting for a lookup once a match is chosen', () => {
    // The list of an earlier lookup is still there to choose from.
    expect(lookupReducer(asked, { type: 'chose', recordingId: match.recordingId })).toMatchObject({
      looking: false,
      choosing: match.recordingId,
    });
  });

  it('keeps the matches when the album of the chosen match could not be had, and not when the lookup could not', () => {
    const listed = lookupReducer(UNASKED, { type: 'found', current: true, matches: [match] });
    const chose = lookupReducer(listed, { type: 'chose', recordingId: match.recordingId });
    expect(lookupReducer(chose, { type: 'failed', current: true, of: 'album', failure: busy })).toEqual({
      ...listed,
      failure: busy,
    });
    // A lookup that had the list already is waited for no longer, and its
    // list is not what was found now.
    const again = { ...asked, matches: [match] };
    expect(lookupReducer(again, { type: 'failed', current: true, of: 'lookup', failure: busy })).toEqual({
      ...UNASKED,
      failure: busy,
    });
    // Taken: the list goes, as the form now holds the match.
    expect(lookupReducer(chose, { type: 'taken', current: true })).toEqual(UNASKED);
  });

  it('forgets the matches when they are dismissed, and nothing else', () => {
    const chose = lookupReducer(
      { ...UNASKED, matches: [match] },
      { type: 'chose', recordingId: match.recordingId },
    );
    expect(lookupReducer(chose, { type: 'dismissed' })).toEqual({ ...chose, matches: null });
  });
});
