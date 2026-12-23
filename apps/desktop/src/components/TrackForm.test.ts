import { describe, expect, it } from 'vitest';
import type { TrackMeta } from '@ritsu/protocol';

import { isTrackMetaValid } from './TrackForm';

const track: TrackMeta = {
  title: 'Here We Go',
  artist: 'Lone Alpha; kyOresu',
  album: '',
  albumArtist: '',
  trackNumber: null,
  year: null,
  genre: '',
};

describe('whether a track can be saved', () => {
  it('needs something to be called', () => {
    expect(isTrackMetaValid(track)).toBe(true);
    expect(isTrackMetaValid({ ...track, title: '  ' })).toBe(false);
  });

  it('needs someone to be called by, whoever of several that is', () => {
    // Separators alone name nobody.
    expect(isTrackMetaValid({ ...track, artist: ' ; ' })).toBe(false);
    expect(isTrackMetaValid({ ...track, artist: ';;' })).toBe(false);
    expect(isTrackMetaValid({ ...track, artist: '' })).toBe(false);
    expect(isTrackMetaValid({ ...track, artist: 'A; ' })).toBe(true);
    expect(isTrackMetaValid({ ...track, artist: 'A; B; C' })).toBe(true);
  });
});
