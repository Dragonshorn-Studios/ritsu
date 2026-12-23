import { describe, expect, it } from 'vitest';

import {
  firstArtist,
  hasArtists,
  isAmongArtists,
  joinArtists,
  splitArtists,
} from './artists';

describe('artists of a field', () => {
  it('lists them between semicolons', () => {
    expect(splitArtists('Linkin Park; Jay-Z')).toEqual(['Linkin Park', 'Jay-Z']);
    expect(splitArtists('A;B')).toEqual(['A', 'B']);
    // Separators that name nobody are dropped.
    expect(splitArtists(' ;A;; B; ')).toEqual(['A', 'B']);
    expect(splitArtists(';')).toEqual([]);
    expect(splitArtists('')).toEqual([]);
  });

  it("does not split a name's own punctuation", () => {
    expect(splitArtists('Earth, Wind & Fire')).toEqual(['Earth, Wind & Fire']);
    expect(splitArtists('AC/DC')).toEqual(['AC/DC']);
    expect(splitArtists(' Simon   & Garfunkel ')).toEqual(['Simon & Garfunkel']);
  });

  it('joins them back with one space after the separator', () => {
    expect(joinArtists(['A', ' B ', '', 'C'])).toBe('A; B; C');
    expect(joinArtists([])).toBe('');
    expect(joinArtists(splitArtists('A;B'))).toBe('A; B');
  });

  it('names a folder by the first of them', () => {
    expect(firstArtist('A; B')).toBe('A');
    expect(firstArtist(' ; A ; B')).toBe('A');
    expect(firstArtist('Earth, Wind & Fire')).toBe('Earth, Wind & Fire');
    expect(firstArtist('')).toBe('');
  });

  it('needs at least one for anyone to be named', () => {
    expect(hasArtists('A; B')).toBe(true);
    expect(hasArtists(' ; ')).toBe(false);
    expect(hasArtists('')).toBe(false);
  });

  it('finds someone among them, as names are compared otherwise', () => {
    expect(isAmongArtists('jay-z', 'Linkin Park; Jay-Z')).toBe(true);
    expect(isAmongArtists('Linkin Park', 'Linkin Park; Jay-Z')).toBe(true);
    expect(isAmongArtists('Jay Z', 'Linkin Park')).toBe(false);
    expect(isAmongArtists('', 'Linkin Park')).toBe(false);
  });
});
