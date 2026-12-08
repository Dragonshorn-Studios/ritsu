import { describe, expect, it } from 'vitest';

import { coverAsked, coverCredited, coverFrom, coverTicked, sameArtist } from './cover';

describe('the cover controls of a form', () => {
  it('start from what the titles say', () => {
    expect(coverFrom({ originalArtist: 'The Beatles' })).toEqual({ isCover: true, originalArtist: 'The Beatles' });
    expect(coverFrom({ originalArtist: null })).toEqual({ isCover: true, originalArtist: '' });
    // Not a cover, or an app that said nothing.
    expect(coverFrom(null)).toEqual({ isCover: false, originalArtist: '' });
    expect(coverFrom(undefined)).toEqual({ isCover: false, originalArtist: '' });
  });

  it('make a cover of a named original artist, and take the artist away when unticked', () => {
    const start = coverFrom(null);
    const credited = coverCredited(start, ' The Beatles ');
    expect(credited).toEqual({ isCover: true, originalArtist: ' The Beatles ' });
    expect(coverTicked(credited, false)).toEqual({ isCover: false, originalArtist: '' });
    // Ticked, the artist typed before is kept.
    expect(coverTicked({ isCover: false, originalArtist: 'kept' }, true)).toEqual({
      isCover: true,
      originalArtist: 'kept',
    });
  });

  it('ask for nothing while the titles said nothing and the controls agree', () => {
    expect(coverAsked(coverFrom(null), null)).toBeUndefined();
    expect(coverAsked(coverFrom(undefined), undefined)).toBeUndefined();
    // The controls say "not a cover" in so many words, which is the same to the app.
    expect(coverAsked({ isCover: false, originalArtist: 'ignored' }, null)).toBeUndefined();
  });

  it('send the controls as they stand once the titles said anything, so that a confirmed mark is kept', () => {
    const named: { originalArtist: string } = { originalArtist: 'The Beatles' };
    expect(coverAsked(coverFrom(named), named)).toEqual({ isCover: true, originalArtist: 'The Beatles' });
    expect(coverAsked({ isCover: true, originalArtist: ' The Beatles ' }, named)).toEqual({
      isCover: true,
      originalArtist: 'The Beatles',
    });
    // Said outright not to be a cover, whatever the title says.
    expect(coverAsked({ isCover: false, originalArtist: 'The Beatles' }, named)).toEqual({
      isCover: false,
      originalArtist: '',
    });
    // A cover whose title names nobody, with or without an artist typed.
    const unnamed: { originalArtist: null } = { originalArtist: null };
    expect(coverAsked(coverFrom(unnamed), unnamed)).toEqual({ isCover: true, originalArtist: '' });
    expect(coverAsked({ isCover: true, originalArtist: 'The Beatles' }, unnamed)).toEqual({
      isCover: true,
      originalArtist: 'The Beatles',
    });
    // A cover the titles did not see.
    expect(coverAsked({ isCover: true, originalArtist: '' }, null)).toEqual({ isCover: true, originalArtist: '' });
  });

  it('tell one artist from another whatever the case or the punctuation', () => {
    expect(sameArtist('AC/DC', 'acdc')).toBe(true);
    expect(sameArtist('Jay-Z', 'jay z')).toBe(true);
    expect(sameArtist('The Beatles', 'the beatles.')).toBe(true);
    expect(sameArtist('The Beatles', 'The Rolling Stones')).toBe(false);
    expect(sameArtist('', '')).toBe(false);
  });
});
