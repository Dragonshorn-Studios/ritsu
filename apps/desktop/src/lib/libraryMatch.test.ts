import { describe, expect, it } from 'vitest';

import type { AlbumNode, LibraryTree } from './types';
import { findInLibrary, foldName, likeness, libraryNotes } from './libraryMatch';

/** A track as the scan lists it: from the file's name alone. */
const ref = (artist: string, fileName: string, title: string) => ({ path: `${artist}/${fileName}`, fileName, title });

const album = (artist: string, name: string, ...titles: string[]): AlbumNode => ({
  name,
  path: `${artist}/${name}`,
  tracks: titles.map((title, index) => ref(artist, `${index + 1} - ${title}.mp3`, title)),
});

const library: LibraryTree = {
  root: 'C:/Music',
  unsorted: [],
  artists: [
    {
      name: 'Rick Astley',
      path: 'Rick Astley',
      albums: [
        album('Rick Astley', 'Whenever You Need Somebody', 'Never Gonna Give You Up', 'Together Forever'),
        album(
          'Rick Astley',
          'Whenever You Need Somebody (Deluxe Edition)',
          'Never Gonna Give You Up',
          'Together Forever',
          'Slide',
        ),
      ],
    },
    {
      name: 'Mori Calliope',
      path: 'Mori Calliope',
      albums: [album('Mori Calliope', 'Dead Beats', 'Dead Beats', 'Live Again')],
    },
    {
      name: 'Mori Calliope Ch. hololive',
      path: 'Mori Calliope Ch. hololive',
      albums: [album('Mori Calliope Ch. hololive', 'Reaper Meals', 'Reaper Meals')],
    },
  ],
};

const NEVER = 'Never Gonna Give You Up';
const TOGETHER = 'Together Forever';

describe('foldName', () => {
  it('takes out what makes two spellings of a name the same', () => {
    expect(foldName('Beyoncé')).toBe('beyonce');
    expect(foldName('AC/DC')).toBe('ac dc');
    expect(foldName('  Motörhead!!  ')).toBe('motorhead');
    expect(foldName('Panic! at the Disco')).toBe(foldName('Panic at the Disco'));
  });

  it('leaves nothing for a name without a letter or digit', () => {
    expect(foldName('')).toBe('');
    expect(foldName(' — ')).toBe('');
  });

  it('keeps what tells Japanese names apart', () => {
    // The mark that voices a kana is not an accent: ざ is not さ.
    expect(foldName('さ\u3099っくろ')).toBe(foldName('ざっくろ'));
    expect(foldName('ざっくろ')).not.toBe(foldName('さっくろ'));
  });
});

describe('likeness', () => {
  it('is the same for names that differ only in case, accents, spacing or punctuation', () => {
    expect(likeness('Rick Astley', 'rick  astley!')).toBe('same');
    expect(likeness('Beyoncé', 'beyonce')).toBe('same');
    expect(likeness('AC/DC', 'AC_DC')).toBe('same');
    expect(likeness('Hold Me In Your Arms', 'Hold Me in Your Arms')).toBe('same');
  });

  it('is close when one name is in the other as whole words', () => {
    expect(likeness('Mori Calliope', 'Mori Calliope Ch. hololive')).toBe('close');
    expect(likeness('Mori Calliope Ch. hololive', 'Mori Calliope')).toBe('close');
    expect(likeness('Whenever You Need Somebody', 'Whenever You Need Somebody (1987)')).toBe('close');
  });

  it('is close for a letter left out, changed or swapped with its neighbour', () => {
    expect(likeness('Rick Astly', 'Rick Astley')).toBe('close');
    expect(likeness('Rick Aztley', 'Rick Astley')).toBe('close');
    expect(likeness('Beatels', 'Beatles')).toBe('close');
  });

  it("is nothing for names that don't belong together", () => {
    // A word inside another word, not in the name.
    expect(likeness('Love', 'Gloves')).toBeNull();
    // Too short to tell a like name from chance.
    expect(likeness('EP', 'Epic')).toBeNull();
    expect(likeness('Adele', 'Adle')).toBeNull();
    // Nothing to go by.
    expect(likeness('', 'Rick Astley')).toBeNull();
  });
});

describe('findInLibrary', () => {
  it('finds nothing without a library, or without names to look up', () => {
    const nothing = { album: null, artist: null, held: new Set<string>() };
    expect(findInLibrary(null, 'Rick Astley', 'Whenever You Need Somebody', ['Never Gonna Give You Up'])).toEqual(
      nothing,
    );
    expect(findInLibrary(library, ' ', '', ['Never Gonna Give You Up'])).toEqual(nothing);
  });

  it("finds the download's album under its artist, with the tracks the two share", () => {
    const found = findInLibrary(library, 'Rick Astley', 'Whenever You Need Somebody', [
      'Never Gonna Give You Up',
      'together forever (1987)',
      'Someone (?)',
    ]);
    expect(found.album).toMatchObject({
      artist: 'Rick Astley',
      likeness: 'same',
      tracks: library.artists[0]!.albums[0]!.tracks,
    });
    expect(found.artist).toEqual({ name: 'Rick Astley', likeness: 'same' });
    expect(found.held).toEqual(new Set([NEVER]));
  });

  it("tells an album that is merely like the download's", () => {
    const found = findInLibrary(library, 'Rick Astley', 'whenever you need somebody 1987', []);
    expect(found.album).toMatchObject({ name: 'Whenever You Need Somebody', likeness: 'close' });
  });

  it("prefers the album most like the download's to the one sharing more of its tracks", () => {
    const found = findInLibrary(library, 'Rick Astley', 'Whenever You Need Somebody', [
      'Never Gonna Give You Up',
      'Together Forever',
      'Slide',
    ]);
    expect(found.album?.name).toBe('Whenever You Need Somebody');
    expect(found.held).toEqual(new Set([NEVER, TOGETHER]));
  });

  it("finds an album whoever it is under, when no artist is like the download's", () => {
    const found = findInLibrary(library, 'The Singing Guy', 'Dead Beats', ['Live Again']);
    expect(found.album).toMatchObject({ artist: 'Mori Calliope', name: 'Dead Beats', likeness: 'same' });
    expect(found.artist).toBeNull();
    expect(found.held).toEqual(new Set(['Live Again']));
  });

  it("finds an album of a compilation, which has no artist of its own", () => {
    const found = findInLibrary(library, '', 'Dead Beats', []);
    expect(found.album).toMatchObject({ artist: 'Mori Calliope', name: 'Dead Beats' });
    expect(found.artist).toBeNull();
  });

  it("takes the artist most like the download's, and the one holding most of its tracks after that", () => {
    const exact = findInLibrary(library, 'mori calliope ch hololive', '', ['Reaper Meals']);
    expect(exact.artist).toEqual({ name: 'Mori Calliope Ch. hololive', likeness: 'same' });
    expect(exact.held).toEqual(new Set(['Reaper Meals']));

    const alike = findInLibrary(library, 'Mori Calliope Official', '', ['Dead Beats', 'Live Again', 'Reaper Meals']);
    expect(alike.artist).toEqual({ name: 'Mori Calliope', likeness: 'close' });
    expect(alike.held).toEqual(new Set(['Dead Beats', 'Live Again']));
  });

  it('goes by every artist a field lists, and takes the one most like any of them', () => {
    // An album by several artists is in the library under whichever of them comes first there.
    const both = findInLibrary(library, 'Someone Else; Rick Astley', 'Whenever You Need Somebody', [NEVER]);
    expect(both.artist).toEqual({ name: 'Rick Astley', likeness: 'same' });
    expect(both.album).toMatchObject({ artist: 'Rick Astley', likeness: 'same' });
    // A name that is merely like one of them still counts, after an exact one.
    const alike = findInLibrary(library, 'Mori Calliope Official; Nobody', '', ['Dead Beats']);
    expect(alike.artist).toEqual({ name: 'Mori Calliope', likeness: 'close' });
    // Separators that name nobody name nobody.
    expect(findInLibrary(library, ' ; ', 'Whenever You Need Somebody', []).artist).toBeNull();
  });

  it("counts a track as held by the file its title makes", () => {
    // A colon cannot be in a file's name, and a name is cut at 120 letters.
    const long = 'word '.repeat(40).trim();
    const titles = ['Crown the King: Part Two', long];
    const tree: LibraryTree = {
      root: 'C:/Music',
      unsorted: [],
      artists: [
        {
          name: 'Alohaii',
          path: 'Alohaii',
          albums: [album('Alohaii', 'Singles', 'Crown the King - Part Two', 'word '.repeat(24).trim())],
        },
      ],
    };
    const found = findInLibrary(tree, 'Alohaii', 'Singles', titles);
    expect(found.held.size).toBe(2);
  });

  it("prefers, of two albums that are alike, the one holding more of the download's tracks", () => {
    const deluxe = findInLibrary(library, 'Rick Astley', 'You Need Somebody', ['Slide']);
    expect(deluxe.album?.name).toBe('Whenever You Need Somebody (Deluxe Edition)');
    expect(deluxe.held).toEqual(new Set(['Slide']));
    // Holding the same tracks, the first of them is taken.
    const tied = findInLibrary(library, 'Rick Astley', 'You Need Somebody', ['Together Forever']);
    expect(tied.album?.name).toBe('Whenever You Need Somebody');
  });

  it('holds nothing for a blank title', () => {
    const found = findInLibrary(library, 'Rick Astley', 'Whenever You Need Somebody', ['', '  ']);
    expect(found.held.size).toBe(0);
  });
});

describe('libraryNotes', () => {
  const notes = (albumArtist: string, album: string, titles: string[]) =>
    libraryNotes(findInLibrary(library, albumArtist, album, titles), titles.length);

  it('say nothing when nothing was found', () => {
    expect(notes('Nobody', 'Nothing', ['No Song'])).toEqual({ album: null, artist: null });
  });

  it("name the download's album as already there, and count the tracks the two share", () => {
    expect(
      notes('Rick Astley', 'Whenever You Need Somebody', ['Never Gonna Give You Up', 'Someone', 'Someone Else']),
    ).toEqual({
      album: 'Already in your library: Rick Astley – Whenever You Need Somebody, 2 tracks. 1 of the 3 tracks below is among them.',
      artist: null,
    });
  });

  it('say when every track is there', () => {
    const both = notes('Rick Astley', 'Whenever You Need Somebody', ['Never Gonna Give You Up', 'Together Forever']);
    expect(both.album).toBe(
      'Already in your library: Rick Astley – Whenever You Need Somebody, 2 tracks. All 2 tracks below are among them.',
    );
  });

  it("name an album that is only like the download's as that", () => {
    expect(notes('Rick Astley', 'Hold Me in Your Arms', []).album).toBeNull();
    expect(notes('Rick Astley', 'You Need Somebody', ['Slide']).album).toBe(
      'Like an album in your library: Rick Astley – Whenever You Need Somebody (Deluxe Edition), 3 tracks. The track below is among them.',
    );
  });

  it("name the artist the library has, when the download's is only like it", () => {
    expect(notes('Mori Calliope Official', '', ['Dead Beats', 'Reaper Meals'])).toEqual({
      album: null,
      artist: 'Your library has this artist as “Mori Calliope”. 1 of the 2 tracks below is there already.',
    });
    expect(notes('Mori Calliope Official', '', ['Nothing Here']).artist).toBe(
      'Your library has this artist as “Mori Calliope”.',
    );
  });

  it("count the tracks already under the download's artist, when it has no album", () => {
    const three = notes('Rick Astley', '', ['Never Gonna Give You Up', 'Together Forever', 'Someone']);
    expect(three.artist).toBe('2 of the 3 tracks below are already in your library under Rick Astley.');
    expect(notes('Rick Astley', '', ['Someone']).artist).toBeNull();
  });

  it("count an album's tracks on its note, leaving the artist's alone", () => {
    expect(notes('Rick Astly', 'Whenever You Need Somebody', ['Never Gonna Give You Up', 'Someone'])).toEqual({
      album:
        'Already in your library: Rick Astley – Whenever You Need Somebody, 2 tracks. 1 of the 2 tracks below is among them.',
      artist: 'Your library has this artist as “Rick Astley”.',
    });
  });
});
