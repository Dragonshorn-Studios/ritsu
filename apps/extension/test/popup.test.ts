import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import type { PlaylistEntry, TrackMeta } from '@ritsu/protocol';
import { describe, expect, it, vi } from 'vitest';

// `App.tsx` reaches `extension` at import time; static rendering never calls it.
vi.mock('../src/shared/browser', () => ({ extension: {} }));

import { AlbumLookup } from '../src/popup/AlbumLookup';
import { PlaylistReview } from '../src/popup/App';
import type { Playlist } from '../src/popup/page';

const meta: TrackMeta = {
  title: 'Never Gonna Give You Up',
  artist: 'Rick Astley',
  album: '',
  albumArtist: '',
  trackNumber: null,
  year: null,
  genre: '',
};

const matchedTrack: PlaylistEntry = {
  url: 'https://www.youtube.com/watch?v=video000000',
  title: 'Rick Astley - Never Gonna Give You Up (Official Video)',
  channel: 'Rick Astley',
  durationSec: 213,
  matched: true,
  track: { ...meta, title: 'Never Gonna Give You Up', artist: 'Rick Astley', trackNumber: 1 },
};

const unmatchedTrack: PlaylistEntry = {
  url: 'https://www.youtube.com/watch?v=video100000',
  title: 'Bonus Interview',
  channel: 'Rick Astley',
  durationSec: 300,
  track: { ...meta, title: '', artist: '', trackNumber: 7 },
};

const makeReview = (overrides: Partial<Playlist> = {}): Playlist => ({
  kind: 'playlist',
  probe: {
    kind: 'playlist',
    url: 'https://www.youtube.com/playlist?list=OLAK5uy_example',
    title: 'Whenever You Need Somebody',
    count: 2,
    truncated: false,
    entries: [matchedTrack, unmatchedTrack],
  },
  known: [],
  batch: {
    album: 'Whenever You Need Somebody',
    albumArtist: 'Rick Astley',
    year: 1987,
    genre: 'Pop',
    numbered: false,
  },
  ...overrides,
});

const render = (element: ReturnType<typeof createElement>) =>
  renderToStaticMarkup(createElement(FluentProvider, { theme: webLightTheme }, element));

const pressable = (html: string) =>
  Object.fromEntries(
    [...html.matchAll(/<button([^>]*)>([\s\S]*?)<\/button>/g)].map((button) => [
      (button[2] ?? '').replace(/<[^>]*>/g, '').trim(),
      !/\bdisabled=""?/.test(button[1] ?? ''),
    ]),
  );

const heldInputs = (html: string) =>
  [...html.matchAll(/<input([^>]*)>/g)].map((input) => /\bdisabled=""?/.test(input[1] ?? ''));

describe('popup AlbumLookup', () => {
  const source = {
    album: async () => [],
    release: async () => {
      throw new Error('unused');
    },
  };

  it('renders the caption and skip checkbox when unmatched entries remain, and hides the checkbox when all matched', () => {
    const partial = render(
      createElement(AlbumLookup, {
        album: 'Whenever You Need Somebody',
        entries: [matchedTrack, unmatchedTrack],
        placed: { on: 1, of: 2 },
        source,
        onAlbum: () => ({ on: 1, of: 2 }),
        skipUnmatched: false,
        onSkipUnmatched: () => undefined,
      }),
    );
    expect(partial).toContain('1 of 2 tracks is filled from the release; the other keeps what it had.');
    expect(partial).toContain('Skip the 1 track not matched by MusicBrainz');
    expect(partial).not.toMatch(/type="checkbox"[^>]*checked=""/);

    const skipping = render(
      createElement(AlbumLookup, {
        album: 'Whenever You Need Somebody',
        entries: [matchedTrack, unmatchedTrack],
        placed: { on: 1, of: 2 },
        source,
        onAlbum: () => ({ on: 1, of: 2 }),
        skipUnmatched: true,
        onSkipUnmatched: () => undefined,
      }),
    );
    expect(skipping).toContain('1 of 2 tracks is filled from the release; the other will not be downloaded.');
    expect(skipping).toContain('Skip the 1 track not matched by MusicBrainz');
    expect(skipping).toMatch(/type="checkbox"[^>]*checked=""/);

    const allMatched = render(
      createElement(AlbumLookup, {
        album: 'Whenever You Need Somebody',
        entries: [matchedTrack],
        placed: { on: 1, of: 1 },
        source,
        onAlbum: () => ({ on: 1, of: 1 }),
        skipUnmatched: true,
        onSkipUnmatched: () => undefined,
      }),
    );
    expect(allMatched).toContain('Its one track is filled from the release.');
    expect(allMatched).not.toContain('Skip the');
  });
});

describe('popup PlaylistReview', () => {
  const album = {
    album: async () => [],
    release: async () => {
      throw new Error('unused');
    },
  };

  it('keeps the caption and skip checkbox after remounting ("Just this video" and back), and dims/disables skipped rows', () => {
    const skipping = render(
      createElement(PlaylistReview, {
        state: makeReview({ release: { cover: null, matchedOnly: true, placed: { on: 1, of: 2 } } }),
        skipUnmatched: true,
        album,
        onAlbum: () => ({ on: 1, of: 2 }),
        onSkipUnmatched: () => undefined,
        onThumbnails: () => undefined,
        onTrack: () => undefined,
        onBatch: () => undefined,
      }),
    );
    expect(skipping).toContain('1 of 2 tracks is filled from the release; the other will not be downloaded.');
    expect(skipping).toContain('Skip the 1 track not matched by MusicBrainz');
    expect(skipping).toMatch(/type="checkbox"[^>]*checked=""/);
    expect(skipping).toContain('Not matched by MusicBrainz — will not be downloaded.');
    expect(skipping).not.toContain('>7<');
    // Batch inputs (4) + matched track inputs (2) are enabled; skipped track inputs (2) are disabled.
    expect(heldInputs(skipping)).toEqual([false, false, false, false, false, false, false, false, true, true]);

    const keeping = render(
      createElement(PlaylistReview, {
        state: makeReview({ release: { cover: null, matchedOnly: false, placed: { on: 1, of: 2 } } }),
        skipUnmatched: false,
        album,
        onAlbum: () => ({ on: 1, of: 2 }),
        onSkipUnmatched: () => undefined,
        onThumbnails: () => undefined,
        onTrack: () => undefined,
        onBatch: () => undefined,
      }),
    );
    expect(keeping).toContain('1 of 2 tracks is filled from the release; the other keeps what it had.');
    expect(keeping).not.toContain('Not matched by MusicBrainz — will not be downloaded.');
    expect(heldInputs(keeping)).toEqual([false, false, false, false, false, false, false, false, false, false]);
  });

  it('counts already-saved tracks only among the tracks that will be downloaded', () => {
    const doneUnmatched = {
      id: 1,
      url: unmatchedTrack.url,
      videoId: 'video100000',
      title: unmatchedTrack.title,
      track: meta,
      status: 'done' as const,
      progress: 1,
      speedBps: null,
      etaSec: null,
      error: null,
      filePath: 'Rick Astley/Bonus Interview.mp3',
      source: 'extension' as const,
      batchId: null,
      batchTitle: null,
      thumbnail: null,
      durationSec: 300,
      createdAt: 1790000000,
      updatedAt: 1790000213,
      finishedAt: 1790000213,
    };
    const review = makeReview({
      known: [doneUnmatched],
      release: { cover: null, matchedOnly: true, placed: { on: 1, of: 2 } },
    });
    // Skipping on: the already-downloaded unmatched track is left out, so it is not counted as saved.
    const skipping = render(
      createElement(PlaylistReview, {
        state: review,
        skipUnmatched: true,
        album,
        onAlbum: () => ({ on: 1, of: 2 }),
        onSkipUnmatched: () => undefined,
        onThumbnails: () => undefined,
        onTrack: () => undefined,
        onBatch: () => undefined,
      }),
    );
    expect(skipping).not.toContain('already in your library');

    // Skipping off: the unmatched track is included, so it is counted as saved.
    const keeping = render(
      createElement(PlaylistReview, {
        state: review,
        skipUnmatched: false,
        album,
        onAlbum: () => ({ on: 1, of: 2 }),
        onSkipUnmatched: () => undefined,
        onThumbnails: () => undefined,
        onTrack: () => undefined,
        onBatch: () => undefined,
      }),
    );
    expect(keeping).toContain('One of them is already in your library.');
    expect(pressable(keeping)['Video thumbnails']).toBeUndefined();
  });
});
