/**
 * What the library already holds under names like the ones a download would
 * be filed under. The library is indexed by folder names alone, so folder
 * names are what a name is compared with; `layout.ts` says which folder a
 * name makes.
 */
import { sanitizeComponent } from './layout';
import { splitArtists } from '@ritsu/protocol';
import type { LibraryTree, TrackRef } from './types';

/** How much two names have in common: the same, or merely alike. */
export type Likeness = 'same' | 'close';

/**
 * A name with what makes two spellings of it the same taken out: case,
 * accents, spacing and punctuation.
 */
export function foldName(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
    .trim();
}

/** A name as the file or folder it makes, for comparing; nothing for a blank. */
function keyOf(name: string): string {
  return name.trim() ? foldName(sanitizeComponent(name)) : '';
}

/** True when `a` and `b` differ by one letter put in, left out, changed or swapped with its neighbour. */
function offByOne(a: string, b: string): boolean {
  let at = 0;
  while (at < a.length && at < b.length && a[at] === b[at]) {
    at += 1;
  }
  const restA = a.slice(at);
  const restB = b.slice(at);
  if (restA.length === restB.length) {
    const changed = restA.slice(1) === restB.slice(1);
    const swapped = restA[0] === restB[1] && restA[1] === restB[0] && restA.slice(2) === restB.slice(2);
    return changed || swapped;
  }
  return restA.length > restB.length ? restA.slice(1) === restB : restA === restB.slice(1);
}

/**
 * How much two names have in common. `same` when they differ only in what
 * `foldName` takes out. `close` when one is in the other as whole words (the
 * "Mori Calliope" of "Mori Calliope Ch. hololive") or when they are one
 * letter apart, which is most often a typo. A short name is too easily alike
 * another by chance for either.
 */
export function likeness(a: string, b: string): Likeness | null {
  const x = foldName(a);
  const y = foldName(b);
  if (!x || !y) {
    return null;
  }
  if (x === y) {
    return 'same';
  }
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  if (short.length >= 4 && ` ${long} `.includes(` ${short} `)) {
    return 'close';
  }
  return short.length >= 5 && offByOne(x, y) ? 'close' : null;
}

/** An album of the library named like the one a download would be filed under. */
export interface LibraryAlbum {
  /** The artist folder the album is under. */
  artist: string;
  /** The album's folder. */
  name: string;
  likeness: Likeness;
  tracks: TrackRef[];
}

/** What the library holds under names like a download's. */
export interface LibraryFound {
  album: LibraryAlbum | null;
  /** The artist folder named like the download's album artist. */
  artist: { name: string; likeness: Likeness } | null;
  /**
   * The download's titles that the library holds under that album — or, with
   * no album found, under that artist.
   */
  held: Set<string>;
}

const LEVEL: Record<Likeness, number> = { same: 0, close: 1 };

/**
 * Looks a download's album artist, album and titles up in the library. Of
 * several albums that are alike, it takes the one most like the download's
 * album, then the one under the artist most like its, then the one holding
 * most of its titles; of several artists that are alike, the most like one,
 * then the one holding most of the titles.
 */
export function findInLibrary(
  library: LibraryTree | null,
  albumArtist: string,
  album: string,
  titles: readonly string[],
): LibraryFound {
  const wanted = titles.map((title) => [title, keyOf(title)] as const).filter(([, key]) => key);
  const heldAmong = (tracks: readonly TrackRef[]) => {
    const there = new Set(tracks.map((track) => foldName(track.title)));
    return new Set(wanted.filter(([, key]) => there.has(key)).map(([title]) => title));
  };
  // A download with several album artists, "A; B", is like a library artist
  // that is like any of them.
  const artistKeys = splitArtists(albumArtist).map(keyOf);
  const artistLikeOf = (name: string): Likeness | null => {
    let best: Likeness | null = null;
    for (const key of artistKeys) {
      const like = key ? likeness(key, name) : null;
      if (like && (best === null || LEVEL[like] < LEVEL[best])) {
        best = like;
      }
    }
    return best;
  };
  const albumKey = keyOf(album);

  const found: LibraryFound = { album: null, artist: null, held: new Set() };
  // Lower is better: how like the album is, then how like its artist is, then
  // how many of the titles it holds (a playlist has at most 500).
  let albumRank = Infinity;
  let artistRank = Infinity;
  let artistHeld = new Set<string>();
  for (const artist of library?.artists ?? []) {
    const artistLike = artistLikeOf(artist.name);
    for (const node of artist.albums) {
      const like = albumKey ? likeness(albumKey, node.name) : null;
      if (!like) {
        continue;
      }
      // An album under an artist unlike the download's comes after one under a like artist.
      const rank = (LEVEL[like] * 3 + (artistLike ? LEVEL[artistLike] : 2)) * 10_000 - heldAmong(node.tracks).size;
      if (rank < albumRank) {
        albumRank = rank;
        found.album = { artist: artist.name, name: node.name, likeness: like, tracks: node.tracks };
      }
    }
    if (artistLike) {
      const held = heldAmong(artist.albums.flatMap((node) => node.tracks));
      const rank = LEVEL[artistLike] * (titles.length + 1) - held.size;
      if (rank < artistRank) {
        artistRank = rank;
        artistHeld = held;
        found.artist = { name: artist.name, likeness: artistLike };
      }
    }
  }
  found.held = found.album ? heldAmong(found.album.tracks) : artistHeld;
  return found;
}

/** A number of tracks, spelled out. */
const spelled = (count: number) => `${count} track${count === 1 ? '' : 's'}`;

/** How many of a download's tracks the library holds, when it holds any. */
function share(held: number, total: number, where: string): string {
  if (held === 0) {
    return '';
  }
  if (total === 1) {
    return `The track below is ${where}.`;
  }
  if (held === total) {
    return `All ${spelled(total)} below are ${where}.`;
  }
  return `${held} of the ${total} tracks below ${held === 1 ? 'is' : 'are'} ${where}.`;
}

/** Two sentences as one, leaving out the one that is empty. */
function sentences(first: string, second: string): string {
  return second ? `${first} ${second}` : first;
}

/**
 * What a review says of a find: a note for its album field, and one for its
 * album artist's. Either is `null` when there is nothing to say.
 */
export function libraryNotes(found: LibraryFound, total: number): { album: string | null; artist: string | null } {
  let album: string | null = null;
  if (found.album) {
    const lead = found.album.likeness === 'same' ? 'Already in your library' : 'Like an album in your library';
    const size = `${spelled(found.album.tracks.length)}.`;
    album = sentences(
      `${lead}: ${found.album.artist} – ${found.album.name}, ${size}`,
      share(found.held.size, total, 'among them'),
    );
  }

  let artist: string | null = null;
  if (found.artist) {
    const { name } = found.artist;
    // With an album found, its note says how many of the tracks are there.
    const held = found.album ? 0 : found.held.size;
    artist =
      found.artist.likeness === 'close'
        ? // Filed as typed, these tracks would start a second folder beside the artist's.
          sentences(`Your library has this artist as “${name}”.`, share(held, total, 'there already'))
        : share(held, total, `already in your library under ${name}`) || null;
  }
  return { album, artist };
}
