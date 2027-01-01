import { describe, expect, it } from 'vitest';

import type { AlbumMatch, AlbumRelease, ReleaseDetails, TrackMatch, TrackMeta } from './index';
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

/** A release as the link to its page names it, with its tracks; and the edition of it a release group lists. */
const release: AlbumRelease = {
  title: 'Collision Course',
  year: 2004,
  albumArtists: 'Jay-Z; Linkin Park',
  genres: ['Nu metal'],
  cover: null,
  coverUrl: null,
  tracks: [{ title: 'Numb / Encore', artists: 'Jay-Z; Linkin Park', lengthSec: 205 }],
};
const album: AlbumMatch = {
  releaseId: match.releaseId,
  releaseGroupId: match.releaseGroupId,
  title: 'Collision Course',
  artists: 'Jay-Z; Linkin Park',
  year: 2004,
  releaseType: 'ep',
  trackCount: 7,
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

  it('takes what a link or an id names in place of what was found for the title, and offers a group\'s editions or a release\'s tracks', () => {
    const listed = lookupReducer(UNASKED, { type: 'found', current: true, matches: [match] });
    // A match's album was being asked for: the link's ask takes its place.
    const choosing = lookupReducer(listed, { type: 'chose', recordingId: match.recordingId });
    const asking = lookupReducer(choosing, { type: 'linkAsked' });
    expect(asking).toEqual({ ...UNASKED, opening: true });
    // A release group's editions, to choose a release among.
    const grouped = lookupReducer(asking, { type: 'editions', current: true, editions: [album] });
    expect(grouped).toEqual({ ...UNASKED, editions: [album] });
    // One is chosen: asked for while the others stay, then its tracks in their place.
    const again = lookupReducer(grouped, { type: 'linkAsked' });
    expect(again).toEqual({ ...UNASKED, editions: [album], opening: true });
    const opened = lookupReducer(again, { type: 'opened', current: true, release });
    expect(opened).toEqual({ ...UNASKED, release });
    expect(lookupReducer(asking, { type: 'opened', current: false, release })).toBe(asking);
    expect(lookupReducer(asking, { type: 'editions', current: false, editions: [album] })).toBe(asking);
    // A track taken: the release's tracks go, as the form now holds the track.
    expect(lookupReducer(opened, { type: 'taken', current: true })).toEqual(UNASKED);
    expect(lookupReducer(opened, { type: 'taken', current: false })).toBe(opened);
    // A search for the title goes with what a link brought, as choosing a match does.
    expect(lookupReducer(opened, { type: 'asked' })).toEqual({ ...UNASKED, looking: true });
    expect(lookupReducer(grouped, { type: 'chose', recordingId: match.recordingId })).toEqual({
      ...UNASKED,
      choosing: match.recordingId,
    });
  });

  it('says why what a link named could not be had, and keeps the editions for another to be chosen', () => {
    const asking = lookupReducer(UNASKED, { type: 'linkAsked' });
    expect(lookupReducer(asking, { type: 'failed', current: true, of: 'link', failure: busy })).toEqual({ ...UNASKED, failure: busy });
    // An edition chosen could not be had: the others stay.
    const grouped = { ...UNASKED, editions: [album] };
    expect(lookupReducer(lookupReducer(grouped, { type: 'linkAsked' }), { type: 'failed', current: true, of: 'link', failure: busy })).toEqual({
      ...grouped,
      failure: busy,
    });
    expect(lookupReducer(asking, { type: 'failed', current: false, of: 'link', failure: busy })).toBe(asking);
    // Dismissed: every list goes.
    expect(lookupReducer({ ...grouped, matches: [match], release }, { type: 'dismissed' })).toEqual(UNASKED);
  });

  it('dismisses every list, and waits for nothing more', () => {
    // A release given by hand is being asked for: dismissing the editions ends the wait for it.
    const asking = lookupReducer({ ...UNASKED, editions: [album] }, { type: 'linkAsked' });
    expect(lookupReducer(asking, { type: 'dismissed' })).toEqual(UNASKED);
    // The same of a search asked over a list.
    expect(lookupReducer({ ...UNASKED, matches: [match], looking: true }, { type: 'dismissed' })).toEqual(UNASKED);
    expect(lookupReducer({ ...UNASKED, release, opening: true }, { type: 'dismissed' })).toEqual(UNASKED);
    // And of a match whose album is being asked for: the answer, when it
    // comes, is nobody's, so nothing may be left waiting for it.
    const chose = lookupReducer(
      { ...UNASKED, matches: [match] },
      { type: 'chose', recordingId: match.recordingId },
    );
    const dismissed = lookupReducer(chose, { type: 'dismissed' });
    expect(dismissed).toEqual(UNASKED);
    expect(lookupReducer(dismissed, { type: 'taken', current: false })).toBe(dismissed);
    expect(lookupReducer(dismissed, { type: 'failed', current: false, of: 'album', failure: busy })).toBe(dismissed);
  });
});
