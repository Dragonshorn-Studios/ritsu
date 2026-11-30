import { describe, expect, it } from 'vitest';

import type { TrackMeta } from '@ritsu/protocol';

import { DEFAULT_TEMPLATE, renderLayout } from './layout';

const track = (overrides: Partial<TrackMeta>): TrackMeta => ({
  title: 'Song',
  artist: 'Artist',
  album: 'Album',
  albumArtist: '',
  trackNumber: 1,
  year: null,
  genre: '',
  ...overrides,
});

describe('renderLayout', () => {
  it('files an album under its artist, whoever made a track', () => {
    const feat = track({ artist: 'Alohaii, Kyoresu', albumArtist: 'Alohaii', album: 'Virtual Paradise', title: 'Here We Go' });
    expect(renderLayout(DEFAULT_TEMPLATE, feat)).toBe('Alohaii/Virtual Paradise/01 - Here We Go.mp3');
  });

  it("falls back to the track's artist when the album has none", () => {
    const loose = track({ artist: 'Alohaii, Kyoresu', albumArtist: '  ' });
    expect(renderLayout(DEFAULT_TEMPLATE, loose)).toBe('Alohaii, Kyoresu/Album/01 - Song.mp3');
  });

  it('drops what is empty', () => {
    expect(renderLayout(DEFAULT_TEMPLATE, track({ album: '', trackNumber: null }))).toBe('Artist/Song.mp3');
  });
});
