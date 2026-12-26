import { describe, expect, it } from 'vitest';

import type { PlaylistEntry, PlaylistInfo } from './index';

import {
  batchFor,
  countOf,
  entryTrack,
  incompleteTrack,
  isUnmatchedSkipped,
  offeredEntries,
  suggestedAlbumArtist,
  withBatch,
} from './playlist';

const entry = (title: string, channel: string | null, artist = 'Someone'): PlaylistEntry => ({
  url: `https://www.youtube.com/watch?v=${title}`,
  title,
  channel,
  durationSec: null,
  track: {
    title,
    artist,
    album: '',
    albumArtist: '',
    trackNumber: null,
    year: null,
    genre: '',
  },
});

const playlist = (url: string, title: string, entries: PlaylistEntry[]): PlaylistInfo => ({
  url,
  title,
  count: entries.length,
  truncated: false,
  entries,
});

describe('suggestedAlbumArtist', () => {
  it('is whoever uploaded most of the videos', () => {
    const entries = [
      entry('Here We Go', 'Alohaii'),
      entry('Let Me Dance', 'Alohaii'),
      entry('Lovesick Loop', 'Alohaii'),
      entry('Can I Get To Know U', 'Yuuna Nini'),
    ];
    expect(suggestedAlbumArtist(entries)).toBe('Alohaii');
  });

  it("leaves out the 'Topic' YouTube adds to an artist's own channel", () => {
    expect(suggestedAlbumArtist([entry('Song', 'Rick Astley - Topic'), entry('Other', 'Rick Astley - Topic')])).toBe(
      'Rick Astley',
    );
  });

  it('is nobody on a compilation, or without channels', () => {
    expect(suggestedAlbumArtist([entry('A', 'One'), entry('B', 'Two')])).toBe('');
    expect(suggestedAlbumArtist([entry('A', 'One'), entry('B', 'Two'), entry('C', 'Three')])).toBe('');
    expect(suggestedAlbumArtist([entry('A', null)])).toBe('');
    expect(suggestedAlbumArtist([])).toBe('');
  });
});

describe('withBatch', () => {
  it('gives every track what the batch shares, numbered in the order shown', () => {
    const entries = [entry('First', 'A', 'First Artist'), entry('Second', 'B', 'Second Artist')];
    const tracks = withBatch(entries, {
      album: 'Virtual Paradise',
      albumArtist: 'Alohaii',
      year: 2023,
      genre: 'Pop',
      numbered: true,
    }).map((item) => item.track);
    expect(tracks).toEqual([
      { title: 'First', artist: 'First Artist', album: 'Virtual Paradise', albumArtist: 'Alohaii', trackNumber: 1, year: 2023, genre: 'Pop' },
      { title: 'Second', artist: 'Second Artist', album: 'Virtual Paradise', albumArtist: 'Alohaii', trackNumber: 2, year: 2023, genre: 'Pop' },
    ]);
    // The entries themselves are left as they were.
    expect(entries[0]!.track.album).toBe('');
  });

  it('leaves the numbers out when not asked for', () => {
    const [only] = withBatch([entry('First', 'A')], { album: '', albumArtist: ' A ', year: null, genre: '', numbered: false });
    expect(only.track.trackNumber).toBeNull();
    expect(only.track.albumArtist).toBe('A');
  });

  it('leaves each track the number it says of itself when the batch does not number them', () => {
    // A SoundCloud set numbers its tracks, and so does a release an album was looked up in: the list is then no order to number by.
    const own = (title: string, trackNumber: number | null): PlaylistEntry => ({ ...entry(title, 'Forss'), track: { ...entry(title, 'Forss').track!, trackNumber } });
    const unnumbered = { album: '', albumArtist: '', year: null, genre: '', numbered: false };
    expect(withBatch([own('City Ports', 7), own('Later', null)], unnumbered).map((item) => item.track.trackNumber)).toEqual([7, null]);
    // Numbered in order, each has its place in the list instead.
    expect(withBatch([own('City Ports', 7), own('Later', 9)], { ...unnumbered, numbered: true }).map((item) => item.track.trackNumber)).toEqual([1, 2]);
  });

  it('leaves each track what it says of a field the batch leaves empty', () => {
    // A SoundCloud set's tracks each come with their album, its artist, the
    // year and the genre; a batch that names none of these takes theirs.
    const own = (title: string, year: number, genre: string): PlaylistEntry => ({
      ...entry(title, 'Forss'),
      track: { title, artist: 'Forss', album: 'Soulhack', albumArtist: 'Forss', trackNumber: null, year, genre },
    });
    const tracks = withBatch([own('City Ports', 2003, 'Electronic'), own('Later', 2024, 'House')], {
      album: '',
      albumArtist: '',
      year: null,
      genre: '',
      numbered: false,
    }).map((item) => item.track);
    expect(tracks).toEqual([
      { title: 'City Ports', artist: 'Forss', album: 'Soulhack', albumArtist: 'Forss', trackNumber: null, year: 2003, genre: 'Electronic' },
      { title: 'Later', artist: 'Forss', album: 'Soulhack', albumArtist: 'Forss', trackNumber: null, year: 2024, genre: 'House' },
    ]);
    // What the batch does name is had by every track over its own.
    const over = withBatch([own('City Ports', 2003, 'Electronic')], { album: 'Other', albumArtist: 'Someone', year: 1999, genre: 'Jazz', numbered: true });
    expect(over[0]?.track).toEqual({ title: 'City Ports', artist: 'Forss', album: 'Other', albumArtist: 'Someone', trackNumber: 1, year: 1999, genre: 'Jazz' });
  });

  it('numbers only the tracks that can be had, wherever in the list they stand', () => {
    const withheld = (title: string): PlaylistEntry => ({ ...entry(title, 'A'), unavailableReason: 'SoundCloud offers only a 30-second preview of this track' });
    const tracks = withBatch([entry('First', 'A'), withheld('Second'), entry('Third', 'B')], {
      album: '',
      albumArtist: '',
      year: null,
      genre: '',
      numbered: true,
    });
    expect(tracks.map((item) => item.track.trackNumber)).toEqual([1, null, 2]);
    // The rows stay one for each entry, in the order of the list.
    expect(tracks.map((item) => item.title)).toEqual(['First', 'Second', 'Third']);
  });
});

describe('incompleteTrack', () => {
  it('finds the first track without a title or an artist', () => {
    const fine = entry('First', 'A');
    const nameless = entry('Second', 'B', '  ');
    expect(incompleteTrack([fine, nameless])).toBe(nameless);
    expect(incompleteTrack([fine])).toBeNull();
  });

  it('takes several artists for an artist, and separators alone for none', () => {
    const both = entry('First', 'A', 'A; B');
    expect(incompleteTrack([both])).toBeNull();
    const separators = entry('Third', 'C', ' ; ');
    expect(incompleteTrack([both, separators])).toBe(separators);
  });

  it('asks nothing of a track that cannot be had', () => {
    // It says nothing of itself, and is left out of the download.
    const withheld = { ...entry('Second', 'B', ''), unavailableReason: 'SoundCloud would not say what this track is' };
    expect(incompleteTrack([entry('First', 'A'), withheld])).toBeNull();
  });

  it('asks nothing of an unmatched track while unmatched tracks are skipped, and still checks the matched ones', () => {
    const matched = { ...entry('First', 'A'), matched: true };
    const nameless = entry('Bonus', 'B', '');
    const matchedNameless = { ...entry('Third', 'C', ''), matched: true };
    // Unskipped: the blank bonus track blocks downloading.
    expect(incompleteTrack([matched, nameless])).toBe(nameless);
    // Skipped: only matched tracks are checked.
    expect(incompleteTrack([matched, nameless], { matchedOnly: true })).toBeNull();
    expect(incompleteTrack([matched, nameless, matchedNameless], { matchedOnly: true })).toBe(matchedNameless);
  });
});

describe('skipping unmatched tracks', () => {
  const matched = { ...entry('First', 'A'), matched: true as const };
  const unmatched = entry('Bonus', 'B');
  const unmatchedFalse = { ...entry('Bonus False', 'B'), matched: false as unknown as true };
  const withheld = { ...entry('Preview', 'C'), unavailableReason: 'SoundCloud offers only a 30-second preview of this track' };

  it('identifies only available entries left unmatched when skipping is on', () => {
    expect(isUnmatchedSkipped(unmatched)).toBe(false);
    expect(isUnmatchedSkipped(unmatched, { matchedOnly: false })).toBe(false);
    expect(isUnmatchedSkipped(matched, { matchedOnly: true })).toBe(false);
    expect(isUnmatchedSkipped(unmatched, { matchedOnly: true })).toBe(true);
    expect(isUnmatchedSkipped(unmatchedFalse, { matchedOnly: true })).toBe(true);
    // An entry that already cannot be had keeps its own reason instead.
    expect(isUnmatchedSkipped(withheld, { matchedOnly: true })).toBe(false);
  });

  it('offers only matched available tracks when skipping is on, and all available tracks otherwise', () => {
    const list = [matched, unmatched, unmatchedFalse, withheld];
    expect(offeredEntries(list)).toEqual([matched, unmatched, unmatchedFalse]);
    expect(offeredEntries(list, { matchedOnly: false })).toEqual([matched, unmatched, unmatchedFalse]);
    expect(offeredEntries(list, { matchedOnly: true })).toEqual([matched]);
  });

  it('numbers only the tracks that will be downloaded when skipping unmatched tracks', () => {
    const numbered = { album: 'Album', albumArtist: 'Artist', year: 2025, genre: '', numbered: true };
    const ownNumbered = { ...entry('Own Number', 'A'), track: { ...entry('Own Number', 'A').track!, trackNumber: 7 } };
    const list = [unmatched, matched, withheld, ownNumbered, { ...entry('Second', 'A'), matched: true }];
    expect(withBatch(list, numbered, { matchedOnly: true }).map((item) => item.track.trackNumber)).toEqual([null, 1, null, null, 2]);
    // With skipping off, every available entry is numbered in order.
    expect(withBatch(list, numbered, { matchedOnly: false }).map((item) => item.track.trackNumber)).toEqual([1, 2, null, 3, 4]);
  });
});

describe('batchFor', () => {
  it('takes the title of an album playlist as the album', () => {
    const batch = batchFor(
      playlist('https://www.youtube.com/playlist?list=OLAK5uy_abc', 'Virtual Paradise', [entry('A', 'Alohaii')]),
    );
    expect(batch).toEqual({
      album: 'Virtual Paradise',
      albumArtist: 'Alohaii',
      year: null,
      genre: '',
      numbered: true,
    });
  });

  it('names no album for any other playlist', () => {
    const batch = batchFor(playlist('https://www.youtube.com/playlist?list=RDabc', 'Mix', [entry('A', 'Alohaii')]));
    expect(batch.album).toBe('');
  });

  it('takes a SoundCloud set for the album SoundCloud says it is, by whoever uploaded its tracks', () => {
    const set: PlaylistInfo = {
      url: 'https://soundcloud.com/forss/sets/soulhack',
      title: 'Soulhack',
      count: 2,
      truncated: false,
      albumType: 'album',
      entries: [entry('City Ports', 'Forss'), entry('Flickermood', 'Forss')],
    };
    expect(batchFor(set)).toEqual({ album: 'Soulhack', albumArtist: 'Forss', year: null, genre: '', numbered: true });
    // A playlist someone threw together is no album, though the same tracks are in it.
    expect(batchFor({ ...set, albumType: 'playlist' }).album).toBe('');
    // The artist is read from the tracks that can be had: as many again that
    // SoundCloud would not speak of, and so name no uploader, leave the album its artist.
    const unsaid: PlaylistEntry = {
      url: '',
      title: '',
      channel: null,
      durationSec: null,
      track: null,
      unavailableReason: 'SoundCloud would not say what this track is',
    };
    expect(batchFor({ ...set, count: 4, entries: [...set.entries, unsaid, unsaid] }).albumArtist).toBe('Forss');
  });
});

describe('countOf', () => {
  it('reads a number, and nothing else', () => {
    expect(countOf(' 2023 ')).toBe(2023);
    expect(countOf('99999')).toBe(9999);
    for (const nothing of ['', '  ', 'soon', '20a3', '-1']) {
      expect(countOf(nothing)).toBeNull();
    }
  });
});

describe('entryTrack', () => {
  it('uses the tags the app sent, and seeds from the title and channel when it sent none', () => {
    const fromOldApp: PlaylistEntry = {
      url: 'https://www.youtube.com/watch?v=abc',
      title: 'Rick Astley - Never Gonna Give You Up (Official Video)',
      channel: 'Rick Astley - Topic',
      durationSec: 213,
      track: undefined,
    };
    const seeded = entryTrack(fromOldApp);
    expect(seeded.title).toBe('Rick Astley - Never Gonna Give You Up (Official Video)');
    expect(seeded.artist).toBe('Rick Astley');

    const nullish = entryTrack({ ...fromOldApp, track: null });
    expect(nullish.artist).toBe('Rick Astley');

    const fromNewApp: PlaylistEntry = {
      ...fromOldApp,
      track: { ...seeded, title: 'Cleaned', artist: 'Cleaned Artist' },
    };
    expect(entryTrack(fromNewApp).title).toBe('Cleaned');
  });

  it('falls back to Unknown Artist when there is no channel', () => {
    expect(entryTrack({ ...entry('A', null), track: undefined }).artist).toBe('Unknown Artist');
  });
});
