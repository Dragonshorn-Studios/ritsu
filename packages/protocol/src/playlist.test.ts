import { describe, expect, it } from 'vitest';

import type { PlaylistEntry, PlaylistInfo } from './index';

import { batchFor, countOf, entryTrack, incompleteTrack, suggestedAlbumArtist, withBatch } from './playlist';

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
