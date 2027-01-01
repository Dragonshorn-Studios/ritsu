import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  albumCount,
  albumLookupReducer,
  albumName,
  ALBUM_UNASKED,
  applyAlbum,
  describeDownload,
  describePlaced,
  describeRelease,
  describeSkipUnmatched,
  describeSkipUnmatchedHint,
  nameGrade,
  NONE_ON_RELEASE,
  NO_ALBUM_FOUND,
  placeTracks,
  releasePlaced,
  trackName,
  UNMATCHED_SKIPPED,
  unmatchedCount,
  withoutAlbumCover,
} from './album';
import { albumReleaseSchema, nativeRequestSchema } from './index';
import type { AlbumMatch, AlbumRelease, BatchTags, PlaylistEntry } from './index';
import { withBatch } from './playlist';

const entry = (title: string, durationSec: number | null, artist = 'Sandfall Interactive'): PlaylistEntry => ({
  url: `https://www.youtube.com/watch?v=${encodeURIComponent(title)}`,
  title,
  channel: 'Sandfall Interactive',
  durationSec,
  track: { title, artist, album: '', albumArtist: '', trackNumber: null, year: null, genre: '' },
});

const track = (title: string, lengthSec: number | null, artists = 'Lorien Testard'): AlbumRelease['tracks'][number] => ({
  title,
  artists,
  lengthSec,
});

const COVER = 'data:image/jpeg;base64,a-cover';
const ADDRESS = 'https://coverartarchive.org/release/e07a1cd6-c286-4f81-a770-5cbcdb57f370/front';

const release = (tracks: AlbumRelease['tracks'], said: Partial<AlbumRelease> = {}): AlbumRelease => ({
  title: 'Clair Obscur: Expedition 33: Original Soundtrack',
  year: 2025,
  tracks,
  albumArtists: 'Lorien Testard',
  genres: ['Soundtrack'],
  cover: COVER,
  coverUrl: ADDRESS,
  ...said,
});

const batch: BatchTags = { album: '', albumArtist: 'Sandfall Interactive', year: null, genre: '', numbered: true };

const ALBUM = 'Clair Obscur: Expedition 33 (Original Soundtrack) ';
const numbered = (number: number, name: string, durationSec: number | null) => entry(`${ALBUM}${String(number).padStart(2, '0')} - ${name}`, durationSec);

/** The playlist YouTube holds for the soundtrack, and MusicBrainz's release of it, as both answered on 2026-12-26: 174 videos, 154 tracks. */
const real = JSON.parse(readFileSync(new URL('../fixtures/album-clair-obscur.json', import.meta.url), 'utf8')) as {
  list: { title: string; channel: string; entries: { title: string; durationSec: number }[] };
  release: { title: string; date: string; tracks: { title: string; artists: string[]; lengthSec: number }[] };
};

describe('trackName', () => {
  it('takes what comes after the number a list puts in its titles', () => {
    expect(trackName('Clair Obscur: Expedition 33 (Original Soundtrack) 01 - Alicia')).toBe('Alicia');
    expect(trackName('04 - Lumière à L’Aube')).toBe('Lumière à L’Aube');
    // After the last of them, and with any of the dashes a title is written with.
    expect(trackName(`${ALBUM}- 139 - Lumière's Opera - Continuer à t'aimer (piano)`)).toBe(
      "Lumière's Opera - Continuer à t'aimer (piano)",
    );
    expect(trackName('03 – Lumière')).toBe('Lumière');
    expect(trackName('03. Lumière')).toBe('Lumière');
    // A name that has a number of its own is no number of a track: the last one is.
    expect(trackName('Expedition 33 - 01 - Alicia')).toBe('Alicia');
  });

  it('leaves a title alone that numbers no track', () => {
    // A year before a dash is no number of a track, nor is the number of a longer one; nor is a dash with no room after it.
    expect(trackName('M83-Midnight City')).toBe('M83-Midnight City');
    expect(trackName('Sandfall Interactive - 2019 - A Year in Lumière')).toBe('Sandfall Interactive - 2019 - A Year in Lumière');
    expect(trackName('Rick Astley - Never Gonna Give You Up (Official Video)')).toBe(
      'Rick Astley - Never Gonna Give You Up (Official Video)',
    );
    expect(trackName('')).toBe('');
  });
});

describe('nameGrade', () => {
  it('knows the same name written two ways', () => {
    expect(nameGrade('Alicia', 'Alicia')).toBe(0);
    expect(nameGrade("Continuer à t'aimer (Lune)", 'Continuer à t’aimer (lune)')).toBe(0);
    expect(nameGrade('Clair - Obscur', 'Clair ‐ Obscur')).toBe(0);
  });

  it('knows a name with a scene said before it, or cut short', () => {
    expect(nameGrade("Lumière à L'Aube", 'Lumière ‐ Lumière à l’Aube')).toBe(1);
    expect(nameGrade('The Whale Next to the Cliff', 'Stone Wave Cliffs ‐ The Whale Next to the Cliff')).toBe(1);
    // YouTube cuts a title at a hundred characters.
    expect(nameGrade("Gestral Village - Continuer à t'aim", 'Gestral Village ‐ Continuer à t’aimer (Gestrals)')).toBe(1);
  });

  it('knows a name spelled nearly the same', () => {
    expect(nameGrade("Monoco's Station - Maelle First Snow", 'Monoco’s Station ‐ Maelle’s First Snow')).toBe(1);
    expect(nameGrade('Yellow Forest - Number the Hours', 'Yellow Forest ‐ Numbers the Hours')).toBe(1);
    // Two letters apart is still nearly; three is another name.
    expect(nameGrade('Numbers the Hours', 'Number the Hour')).toBe(1);
    expect(nameGrade('Numberss the Hours', 'Number the Hour')).toBe(2);
  });

  it('takes an accent for the letter it marks, as a video’s title often leaves it out', () => {
    expect(nameGrade('Lumiere', 'Lumière')).toBe(0);
    expect(nameGrade('Derriere la Porte', 'Derrière la Porte')).toBe(0);
    expect(nameGrade('Lumiere', 'Aube ‐ Lumière')).toBe(1);
  });

  it('will not have one name for another', () => {
    expect(nameGrade('Alicia', 'Gustave')).toBe(2);
    expect(nameGrade('', 'Alicia')).toBe(2);
    expect(nameGrade('Alicia', '')).toBe(2);
    // A name that says more than the release does is another take.
    expect(nameGrade('Alicia (Violin)', 'Alicia')).toBe(2);
    expect(nameGrade('Gustave (Music Box)', 'Gustave')).toBe(2);
    // Too short to be known by a part of another, or by a letter’s difference.
    expect(nameGrade('Lune', 'Firecamp ‐ Lune')).toBe(2);
    expect(nameGrade('Reine', 'Gustave ‐ Reine')).toBe(2);
    expect(nameGrade('Luna', 'Lune')).toBe(2);
    expect(nameGrade('Numbers', 'Number')).toBe(2);
  });
});

describe('placeTracks', () => {
  it('places every track of a list that is the release, by the name its titles give and their order', () => {
    const entries = [numbered(1, 'Alicia', 171), numbered(2, 'Gustave', 229), numbered(3, 'Lumière', 223)];
    expect(placeTracks(entries, release([track('Alicia', 170), track('Gustave', 228), track('Lumière', 222)]))).toEqual([0, 1, 2]);
    // With no lengths to go by, the names and the order are enough.
    const silent = entries.map((at) => ({ ...at, durationSec: null }));
    expect(placeTracks(silent, release([track('Alicia', null), track('Gustave', null), track('Lumière', null)]))).toEqual([0, 1, 2]);
  });

  it('leaves out what the release does not hold, wherever in the list it stands', () => {
    const entries = [
      numbered(1, 'Alicia', 171),
      entry(`${ALBUM}Bonus Track - Gestral Private Club`, 149),
      numbered(2, 'Gustave', 229),
    ];
    expect(placeTracks(entries, release([track('Alicia', 170), track('Gustave', 228)]))).toEqual([0, null, 1]);
  });

  it('is not taken in by a title when the length says it is another recording', () => {
    // Two takes of one song, the shorter one first on the release and last in the list. Only one pair scores, the longer take's, in the list's order; the other is left rather than paired wrongly.
    const entries = [numbered(1, 'Gustave', 228), numbered(2, 'Gustave', 74)];
    expect(placeTracks(entries, release([track('Gustave', 73), track('Gustave', 228)]))).toEqual([null, 0]);
    // A video that runs to nearly a quarter of an hour more than its track is not it either, title or no title.
    expect(placeTracks([numbered(1, 'Gustave', 229)], release([track('Gustave', 1400)]))).toEqual([null]);
  });

  it('goes by the length within five seconds, and within fifteen when the name agrees in every other way', () => {
    const named = (durationSec: number | null) => release([track('Alicia', 170)]);
    // The same name: five seconds apart is the same take, fifteen nearly it, sixteen another.
    expect(placeTracks([numbered(1, 'Alicia', 175)], named(175))).toEqual([0]);
    expect(placeTracks([numbered(1, 'Alicia', 176)], named(176))).toEqual([0]);
    expect(placeTracks([numbered(1, 'Alicia', 185)], named(185))).toEqual([0]);
    expect(placeTracks([numbered(1, 'Alicia', 186)], named(186))).toEqual([null]);
    // The scene said before the name is one letter of doubt already: fifteen seconds is then another take.
    const withScene = release([track("Gustave's Theme - Alicia", 200)]);
    expect(placeTracks([numbered(1, 'Alicia', 205)], withScene)).toEqual([0]);
    expect(placeTracks([numbered(1, 'Alicia', 206)], withScene)).toEqual([null]);
    expect(placeTracks([numbered(1, 'Alicia', null)], withScene)).toEqual([null]);
    // A length nobody knows is no length to go by: the name has to be the same.
    expect(placeTracks([numbered(1, 'Alicia', null)], release([track('Alicia', 170)]))).toEqual([0]);
    expect(placeTracks([numbered(1, 'Alicia', 171)], release([track('Alicia', null)]))).toEqual([0]);
  });

  it('gives each track to one entry at most, and places the most that can be', () => {
    // Three takes of one name in the list and on the release, all alike: each entry has its own.
    const same = (name: string, durationSec: number | null) => [
      numbered(1, name, durationSec),
      numbered(2, name, durationSec),
      numbered(3, name, durationSec),
    ];
    expect(placeTracks(same('Gustave', 228), release([track('Gustave', 228), track('Gustave', 228), track('Gustave', 228)]))).toEqual([0, 1, 2]);
    // The first entry is nearly the release's first track and exactly its second: the second is taken, as either leaves the rest placeable.
    expect(placeTracks([numbered(1, 'Alicia', 176), numbered(2, 'Gustave', 229)], release([track('Alicia', 170), track('Alicia', 176), track('Gustave', 228)]))).toEqual([1, 2]);
    // The more pairs beat the better score. Each entry is named as a release's track with a word said before it, so that all five placed nearly (five times 12) are worth more than four placed exactly (four times 16).
    const names = [
      'Alpha Six Bravo Five Charlie Four Delta Three Omega Two',
      'Bravo Five Charlie Four Delta Three Omega Two',
      'Charlie Four Delta Three Omega Two',
      'Delta Three Omega Two',
      'Omega Two',
    ];
    const almost = names.map((name, at) => entry(`${ALBUM}0${at + 1} - ${name}`, 100));
    expect(placeTracks(almost, release([`Zulu One ${names[0]}`, ...names.slice(0, 4)].map((name) => track(name, 100))))).toEqual([0, 1, 2, 3, 4]);
    // A track is never given to an entry of another name, whatever the length says: here the list is the release backwards, and only the later entry's pair stands.
    expect(placeTracks([numbered(1, 'Alicia', 200), numbered(2, 'Gustave', 200)], release([track('Gustave', 200), track('Alicia', 200)]))).toEqual([null, 0]);
    // Of two entries that nearly fit one track, the one that can have no other takes it.
    expect(
      placeTracks(
        [numbered(1, 'Omega Two', 100), numbered(2, 'Zulu One', 100)],
        release([track('Yankee Three', 100), track('Omega Two Zulu One', 100)]),
      ),
    ).toEqual([1, null]);
    // The weaker of two pairs is not taken in place of the stronger, whatever it would leave placeable.
    expect(
      placeTracks(
        [numbered(1, 'Omega Two', 100), numbered(2, 'Zulu One', 100)],
        release([track('Zulu One', 100), track('Omega Two Zulu One', 100)]),
      ),
    ).toEqual([null, 0]);
  });

  it('keeps to the order: an entry takes no track that stands before the one given to an entry before it', () => {
    // The list is the release backwards: one of the two can be placed, and it is the pair that scores more.
    const entries = [numbered(1, 'Gustave', 235), numbered(2, 'Alicia', 170)];
    expect(placeTracks(entries, release([track('Alicia', 170), track('Gustave', 228)]))).toEqual([null, 0]);
    // Alike in score, the pair given to the later entry is the one kept.
    expect(placeTracks([numbered(1, 'Gustave', 228), numbered(2, 'Alicia', 170)], release([track('Alicia', 170), track('Gustave', 228)]))).toEqual([null, 0]);
  });

  it('is not taken in by a title with only some words of another in it', () => {
    const entries = [numbered(1, 'Lumière à L’Aube', 999), numbered(2, 'The Whale', 118)];
    expect(
      placeTracks(
        entries,
        release([track('Lumière ‐ Le Grand Café de Lumière', 146), track('Stone Wave Cliffs ‐ The Whale Next to the Cliff', 118)]),
      ),
    ).toEqual([null, null]);
  });

  it('places nothing that cannot be had', () => {
    const unsaid: PlaylistEntry = { ...entry(`${ALBUM}01 - Alicia`, 171), url: '', unavailableReason: 'SoundCloud would not say what this track is' };
    expect(placeTracks([unsaid], release([track('Alicia', 170)]))).toEqual([null]);
  });

  it('places the soundtrack of Clair Obscur as MusicBrainz holds it, and leaves its extras alone', () => {
    const entries = real.list.entries.map((at) => entry(at.title, at.durationSec));
    const tracks = real.release.tracks.map((at) => track(at.title, at.lengthSec, at.artists.join(';')));
    const started = performance.now();
    const placed = placeTracks(entries, release(tracks));
    // All 154 numbered tracks, each on its own, in order; the 20 videos that are not on the release are left.
    const on = placed.filter((at) => at !== null);
    expect(on).toHaveLength(154);
    expect(new Set(on).size).toBe(154);
    expect(on).toEqual([...on].sort((a, b) => (a as number) - (b as number)));
    expect(performance.now() - started).toBeLessThan(2000);
    // The 20 left are the ones the channel added to the numbered tracks.
    expect(placed.flatMap((at, index) => (at === null ? [index + 1] : []))).toEqual([
      10, 31, 34, 35, 36, 37, 38, 49, 54, 57, 71, 72, 73, 138, 144, 151, 158, 160, 168, 174,
    ]);
    // A track the channel named without the scene it is in.
    expect(placed[3]).toBe(3);
    // One the channel named with its scene but without the release's punctuation.
    expect(placed[50]).toBe(42);
    // One spelled another way.
    expect(placed[81]).toBe(68);
    // The first of the list, the last of the numbered ones, and a long video after them.
    expect(placed[0]).toBe(0);
    expect(placed[172]).toBe(153);
    expect(placed[173]).toBeNull();
  });
});

describe('applyAlbum', () => {
  it('fills the review from the release: its tracks, its name, who it is by, when it came out and its cover', () => {
    const entries = [numbered(1, 'Alicia', 171), entry(`${ALBUM}Bonus Track - Gestral Private Club`, 149), numbered(2, 'Gustave', 229)];
    const applied = applyAlbum(entries, { ...batch, album: 'typed anyway' }, release([track('Alicia', 170), track('Gustave', 228, 'Lorien Testard; Alice Duport-Percier')]));
    expect(applied.placed).toBe(2);
    const tags = applied.entries.map((at) => at.track);
    expect(tags[0]).toEqual({ title: 'Alicia', artist: 'Lorien Testard', album: '', albumArtist: '', trackNumber: 1, year: null, genre: '' });
    expect(tags[2]).toEqual({ title: 'Gustave', artist: 'Lorien Testard; Alice Duport-Percier', album: '', albumArtist: '', trackNumber: 2, year: null, genre: '' });
    // The release does not hold the bonus track: it keeps its title, and the artist the channel stood in for becomes the release's.
    expect(tags[1]).toEqual({ title: `${ALBUM}Bonus Track - Gestral Private Club`, artist: 'Lorien Testard', album: '', albumArtist: '', trackNumber: null, year: null, genre: '' });
    expect(applied.batch).toEqual({ album: 'Clair Obscur: Expedition 33: Original Soundtrack', albumArtist: 'Lorien Testard', year: 2025, genre: 'Soundtrack', numbered: false });
    // Every file gets the release's cover, and the review is given it to show; the entries' own tags are left as they were.
    expect(applied.entries.map((at) => at.coverUrl)).toEqual([ADDRESS, ADDRESS, ADDRESS]);
    expect(applied.cover).toEqual({ preview: COVER, url: ADDRESS });
    // Downloaded, each track has its place on the release, and the one the release does not hold has no number, whatever its place in the list.
    expect(withBatch(applied.entries, applied.batch).map((at) => at.track.trackNumber)).toEqual([1, null, 2]);
    expect(entries[0]!.track.title).toBe(`${ALBUM}01 - Alicia`);
    expect(entries[0]).not.toHaveProperty('coverUrl');
  });

  it('changes nothing when the release holds none of the entries, whoever it is by and whatever it has for a cover', () => {
    const entries = [numbered(1, 'Alicia', 171), numbered(2, 'Gustave', 229)];
    const typed = { ...batch, album: 'Typed anyway' };
    const other = release([track('Gustave', 74), track('Maelle', 100)], { title: 'Another Album', year: 1999, genres: ['Jazz'] });
    expect(applyAlbum(entries, typed, other)).toEqual({ entries, batch: typed, placed: 0, cover: null });
  });

  it('leaves the cover of a release chosen before behind', () => {
    const entries = [numbered(1, 'Alicia', 171), entry(`${ALBUM}Bonus Track - Gestral Private Club`, 149)];
    const first = applyAlbum(entries, batch, release([track('Alicia', 170)])).entries;
    expect(first.map((at) => at.coverUrl)).toEqual([ADDRESS, ADDRESS]);
    // One with a cover of its own replaces it, on the entries the release does not hold as well.
    const second = release([track('Alicia', 170)], { coverUrl: 'https://coverartarchive.org/release/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/front' });
    const again = applyAlbum(first, batch, second);
    expect(again.cover?.url).toBe(second.coverUrl);
    expect(again.entries.map((at) => at.coverUrl)).toEqual([second.coverUrl, second.coverUrl]);
    // One with none leaves no cover at all, not the one before.
    const bare = release([track('Alicia', 170)], { cover: null, coverUrl: null });
    const undone = applyAlbum(again.entries, batch, bare);
    expect(undone.cover).toBeNull();
    expect(undone.entries.map((at) => Object.hasOwn(at, 'coverUrl'))).toEqual([false, false]);
  });

  it('gives the cover to the entries that can be had only, and takes one only from where it can be fetched', () => {
    const unsaid: PlaylistEntry = { ...entry(`${ALBUM}02 - Gustave`, 229), url: '', unavailableReason: 'SoundCloud would not say what this track is' };
    const filled = applyAlbum([numbered(1, 'Alicia', 171), unsaid], batch, release([track('Alicia', 170), track('Gustave', 228)]));
    expect(filled.entries.map((at) => at.coverUrl)).toEqual([ADDRESS, undefined]);
    expect(filled.entries[1]).not.toHaveProperty('coverUrl');
    // Nowhere to fetch the whole cover from is no cover, whatever there is to show; nor is a picture without it.
    const shown = applyAlbum([numbered(1, 'Alicia', 171)], batch, release([track('Alicia', 170)], { coverUrl: null }));
    expect(shown.cover).toBeNull();
    expect(shown.entries[0]).not.toHaveProperty('coverUrl');
    const unseen = applyAlbum([numbered(1, 'Alicia', 171)], batch, release([track('Alicia', 170)], { cover: null }));
    expect(unseen.cover).toBeNull();
    expect(unseen.entries[0]).not.toHaveProperty('coverUrl');
  });

  it('leaves an entry the release does not hold its own number, typed or not', () => {
    const typed = { ...entry(`${ALBUM}03 - Bonus Track`, 149), track: { ...entry('x', 1).track!, trackNumber: 3 } };
    const [, kept] = applyAlbum([numbered(1, 'Alicia', 171), typed], batch, release([track('Alicia', 170)])).entries;
    expect(kept!.track.trackNumber).toBe(3);
    const [, untyped] = applyAlbum([numbered(1, 'Alicia', 171), entry(`${ALBUM}03 - Bonus Track`, 149)], batch, release([track('Alicia', 170)])).entries;
    expect(untyped!.track.trackNumber).toBeNull();
  });

  it('takes the channel for the name standing in for an artist, whatever it is called', () => {
    // The artist is the channel's name as a video gives it, with what YouTube adds to it; the release names the artist.
    const topic: PlaylistEntry = { ...entry(`${ALBUM}Bonus Track - Gestral Private Club`, 149, 'Lorien Testard'), channel: 'Lorien Testard - Topic' };
    const by = release([track('Alicia', 170)], { albumArtists: 'Someone Else' });
    const [, kept] = applyAlbum([numbered(1, 'Alicia', 171), topic], batch, by).entries;
    expect(kept!.track.artist).toBe('Someone Else');
    // An artist that is not the channel's is kept.
    const theirs: PlaylistEntry = { ...topic, track: { ...topic.track, artist: 'Alice Duport-Percier' } };
    const [, own] = applyAlbum([numbered(1, 'Alicia', 171), theirs], batch, by).entries;
    expect(own!.track.artist).toBe('Alice Duport-Percier');
  });

  it('keeps what was typed of a track the release does not hold', () => {
    const typed = { ...entry(`${ALBUM}Bonus Track - Sciel (Piano)`, 237), track: { ...entry('x', 1).track!, title: 'Sciel (Piano)', artist: 'Lorien Testard; Alice Duport-Percier' } };
    const [kept] = applyAlbum([typed], batch, release([track('Alicia', 170)])).entries;
    expect(kept!.track).toEqual({ title: 'Sciel (Piano)', artist: 'Lorien Testard; Alice Duport-Percier', album: '', albumArtist: '', trackNumber: null, year: null, genre: '' });
  });

  it('goes by the tracks where the release names no artist of its own, and leaves what it says nothing of', () => {
    const entries = [numbered(1, 'Alicia', 171), entry(`${ALBUM}Bonus Track - Hold me Esquie`, 184)];
    const applied = applyAlbum(
      entries,
      { ...batch, year: 2024, genre: 'typed' },
      release([track('Alicia', 170, 'Lorien Testard'), track('Gustave', 228, 'Lorien Testard'), track('Alicia', 170, 'Alice Duport-Percier')], {
        title: '',
        year: null,
        albumArtists: '',
        genres: [],
        coverUrl: null,
      }),
    );
    expect(applied.batch).toEqual({ album: '', albumArtist: 'Lorien Testard', year: 2024, genre: 'typed', numbered: false });
    // A track the release credits to nobody is by the artist most of its tracks name.
    expect(applied.entries[0]!.track.artist).toBe('Lorien Testard');
    expect(applied.entries[1]!.track.artist).toBe('Lorien Testard');
    expect(applied.entries[0]).not.toHaveProperty('coverUrl');
    expect(applied.cover).toBeNull();
  });

  it('leaves what the release says nothing of as it was typed', () => {
    // A release that names no artist of its own is by the one its tracks most often name, counted over its own tracks.
    const several = release([track('Alicia', 170, 'Alice Duport-Percier'), track('Gustave', 228, 'Lorien Testard'), track('Maelle', 200, 'Lorien Testard'), track('Esquie', 150, '')], { albumArtists: '' });
    const applied = applyAlbum([numbered(4, 'Esquie', 150), entry(`${ALBUM}Bonus Track`, 100)], batch, several);
    expect(applied.batch.albumArtist).toBe('Lorien Testard');
    // A track the release credits to nobody is by that artist.
    expect(applied.entries[0]!.track.artist).toBe('Lorien Testard');
    // A release that says no title leaves the album as it was typed.
    expect(applyAlbum([numbered(1, 'Alicia', 171)], { ...batch, album: 'Typed' }, release([track('Alicia', 170)], { title: '' })).batch.album).toBe('Typed');
  });

  it('leaves the album artist alone where neither the release nor its tracks name one', () => {
    const applied = applyAlbum([numbered(1, 'Alicia', 171)], batch, release([track('Alicia', 170, '')], { albumArtists: '' }));
    expect(applied.batch.albumArtist).toBe('Sandfall Interactive');
    expect(applied.entries[0]!.track.artist).toBe('Sandfall Interactive');
  });

  it('says how many were placed', () => {
    const entries = real.list.entries.map((at) => entry(at.title, at.durationSec));
    expect(applyAlbum(entries, batch, release(real.release.tracks.map((at) => track(at.title, at.lengthSec, at.artists.join(';'))))).placed).toBe(154);
  });

  it("takes the release's cover off again, and nothing else with it", () => {
    const filled = applyAlbum([numbered(1, 'Alicia', 171), entry(`${ALBUM}Bonus Track - Gestral Private Club`, 149)], batch, release([track('Alicia', 170)])).entries;
    expect(filled.map((at) => at.matched)).toEqual([true, undefined]);
    expect(filled[1]).not.toHaveProperty('matched');
    const again = withoutAlbumCover(filled);
    expect(again.map((at) => at.coverUrl)).toEqual([undefined, undefined]);
    expect(again[0]).not.toHaveProperty('coverUrl');
    // The track the release named stays named, numbered, and marked as matched.
    expect(again[0]!.track).toEqual(filled[0]!.track);
    expect(again[0]!.matched).toBe(true);
    expect(again[1]!.track.title).toBe(`${ALBUM}Bonus Track - Gestral Private Club`);
    expect(again[1]).not.toHaveProperty('matched');
    // An entry without the cover is the same entry.
    expect(withoutAlbumCover(again)[1]).toBe(again[1]);
  });

  it('marks only the entries placed on the chosen release, and replaces those marks when another release is chosen', () => {
    const entries = [numbered(1, 'Alicia', 171), numbered(2, 'Gustave', 229), entry(`${ALBUM}Bonus`, 120)];
    const first = applyAlbum(entries, batch, release([track('Alicia', 170)]));
    expect(first.entries.map((at) => at.matched)).toEqual([true, undefined, undefined]);
    expect(first.entries[1]).not.toHaveProperty('matched');
    expect(first.entries[2]).not.toHaveProperty('matched');
    expect(entries[0]).not.toHaveProperty('matched');
    expect(unmatchedCount(first.entries)).toBe(2);

    // Choosing another release that places Gustave instead clears Alicia and marks Gustave.
    const second = applyAlbum(first.entries, first.batch, release([track('Gustave', 228)]));
    expect(second.entries.map((at) => at.matched)).toEqual([undefined, true, undefined]);
    expect(second.entries[0]).not.toHaveProperty('matched');
    expect(unmatchedCount(second.entries)).toBe(2);

    // A release that holds none leaves the previous marks untouched.
    const none = applyAlbum(second.entries, second.batch, release([track('Nowhere Near', 100)]));
    expect(none.placed).toBe(0);
    expect(none.entries.map((at) => at.matched)).toEqual([undefined, true, undefined]);
  });

  it('counts only available entries as unmatched, leaving unavailable entries out', () => {
    const unsaid: PlaylistEntry = { ...entry(`${ALBUM}02 - Gustave`, 229), url: '', unavailableReason: 'SoundCloud would not say what this track is' };
    const filled = applyAlbum([numbered(1, 'Alicia', 171), unsaid], batch, release([track('Alicia', 170), track('Gustave', 228)]));
    expect(unmatchedCount(filled.entries)).toBe(0);
    const partial = applyAlbum([numbered(1, 'Alicia', 171), entry(`${ALBUM}Bonus`, 120), unsaid], batch, release([track('Alicia', 170)]));
    expect(unmatchedCount(partial.entries)).toBe(1);
  });
});

describe('describeRelease', () => {
  it('says what kind of release it is, when it came out, and how many tracks it has', () => {
    const match: AlbumMatch = {
      releaseId: 'e07a1cd6-c286-4f81-a770-5cbcdb57f370',
      releaseGroupId: 'd9f43de3-6c67-46e2-bfb7-9c398167fe41',
      title: 'Clair Obscur: Expedition 33: Original Soundtrack',
      artists: 'Lorien Testard',
      year: 2025,
      releaseType: 'album',
      trackCount: 154,
    };
    expect(describeRelease(match)).toBe('Album  ·  2025  ·  154 tracks');
    expect(describeRelease({ ...match, releaseType: 'single', trackCount: 1 })).toBe('Single  ·  2025  ·  1 track');
    expect(describeRelease({ ...match, releaseType: 'ep', year: null, trackCount: 4 })).toBe('EP  ·  4 tracks');
    expect(describeRelease({ ...match, releaseType: 'other', year: null, trackCount: null })).toBe('');
  });
});

describe('describePlaced, describeSkipUnmatched, describeDownload', () => {
  it('says how many of the tracks the release holds, and what becomes of the rest', () => {
    expect(describePlaced(154, 174)).toBe('154 of 174 tracks are filled from the release; the others keep what they had.');
    expect(describePlaced(0, 174)).toBe('0 of 174 tracks are filled from the release; the others keep what they had.');
    expect(describePlaced(174, 174)).toBe('All 174 tracks are filled from the release.');
    expect(describePlaced(174, 174, true)).toBe('All 174 tracks are filled from the release.');
    expect(describePlaced(1, 1)).toBe('Its one track is filled from the release.');
    expect(describePlaced(1, 2)).toBe('1 of 2 tracks is filled from the release; the other keeps what it had.');
    expect(describePlaced(1, 2, true)).toBe('1 of 2 tracks is filled from the release; the other will not be downloaded.');
    expect(describePlaced(154, 174, true)).toBe('154 of 174 tracks are filled from the release; the others will not be downloaded.');
    expect(describePlaced(173, 174, true)).toBe('173 of 174 tracks are filled from the release; the other will not be downloaded.');
  });

  it('labels the option to skip unmatched tracks and the download button', () => {
    expect(describeSkipUnmatched(1)).toBe('Skip the 1 track not matched by MusicBrainz');
    expect(describeSkipUnmatched(20)).toBe('Skip the 20 tracks not matched by MusicBrainz');
    expect(describeSkipUnmatchedHint(1)).toBe('Leave out of the download the track the release did not hold.');
    expect(describeSkipUnmatchedHint(20)).toBe('Leave out of the download the tracks the release did not hold.');
    expect(UNMATCHED_SKIPPED).toBe('Not matched by MusicBrainz — will not be downloaded.');
    expect(describeDownload(174, 174)).toBe('Download all 174');
    expect(describeDownload(0, 0)).toBe('Download all 0');
    expect(describeDownload(154, 174)).toBe('Download 154');
    expect(describeDownload(1, 2)).toBe('Download 1');
  });
});

describe('albumLookupReducer', () => {
  const one: AlbumMatch = {
    releaseId: 'e07a1cd6-c286-4f81-a770-5cbcdb57f370',
    releaseGroupId: 'd9f43de3-6c67-46e2-bfb7-9c398167fe41',
    title: 'Clair Obscur: Expedition 33: Original Soundtrack',
    artists: 'Lorien Testard',
    year: 2025,
    releaseType: 'album',
    trackCount: 154,
  };

  it('asks, and shows what was found or that nothing was', () => {
    const asking = albumLookupReducer(ALBUM_UNASKED, { type: 'asked' });
    expect(asking.looking).toBe(true);
    const found = albumLookupReducer(asking, { type: 'found', current: true, matches: [one] });
    expect(found).toEqual({ ...ALBUM_UNASKED, matches: [one] });
    expect(albumLookupReducer(asking, { type: 'found', current: true, matches: [] }).failure).toBe(NO_ALBUM_FOUND);
    expect(albumLookupReducer(found, { type: 'dismissed' }).matches).toBeNull();
  });

  it('changes nothing with an answer nobody waits for', () => {
    const asking = albumLookupReducer(ALBUM_UNASKED, { type: 'asked' });
    expect(albumLookupReducer(asking, { type: 'found', current: false, matches: [one] })).toBe(asking);
    expect(albumLookupReducer(asking, { type: 'failed', current: false, of: 'search', failure: 'x' })).toBe(asking);
  });

  it('says why an ask came to nothing, and keeps the releases for another to be chosen', () => {
    const asking = albumLookupReducer(ALBUM_UNASKED, { type: 'asked' });
    const failed = albumLookupReducer(asking, { type: 'failed', current: true, of: 'search', failure: 'MusicBrainz is busy right now. Try again in a moment.' });
    expect(failed).toEqual({ ...ALBUM_UNASKED, failure: 'MusicBrainz is busy right now. Try again in a moment.' });
    const choosing = albumLookupReducer({ ...ALBUM_UNASKED, matches: [one] }, { type: 'chose', releaseId: one.releaseId });
    expect(choosing).toEqual({ ...ALBUM_UNASKED, matches: [one], choosing: one.releaseId });
    expect(albumLookupReducer(choosing, { type: 'failed', current: true, of: 'release', failure: 'MusicBrainz no longer knows that release.' })).toEqual({
      ...ALBUM_UNASKED,
      matches: [one],
      failure: 'MusicBrainz no longer knows that release.',
    });
  });

  it('ends with what the chosen release placed, and lets it go', () => {
    const choosing = albumLookupReducer({ ...ALBUM_UNASKED, matches: [one] }, { type: 'chose', releaseId: one.releaseId });
    expect(albumLookupReducer(choosing, { type: 'placed', current: true, on: 154, of: 174 })).toEqual({
      ...ALBUM_UNASKED,
      placed: { on: 154, of: 174 },
    });
    expect(albumLookupReducer(choosing, { type: 'placed', current: false, on: 154, of: 174 })).toBe(choosing);
    // What a release that holds nothing of the list is told: not a placement, a failure that keeps the releases.
    expect(albumLookupReducer(choosing, releasePlaced(154, 174))).toEqual({ ...ALBUM_UNASKED, placed: { on: 154, of: 174 } });
    expect(albumLookupReducer(choosing, releasePlaced(0, 174))).toEqual({ ...ALBUM_UNASKED, matches: [one], failure: NONE_ON_RELEASE });
  });

  it('starts over when the album is named another way, and keeps saying what a release filled', () => {
    const asking = albumLookupReducer(ALBUM_UNASKED, { type: 'asked' });
    expect(albumLookupReducer(asking, { type: 'edited' })).toEqual(ALBUM_UNASKED);
    const choosing = albumLookupReducer({ ...ALBUM_UNASKED, matches: [one] }, { type: 'chose', releaseId: one.releaseId });
    expect(albumLookupReducer(choosing, { type: 'edited' })).toEqual(ALBUM_UNASKED);
    const placed = { ...ALBUM_UNASKED, placed: { on: 154, of: 174 } };
    expect(albumLookupReducer({ ...placed, failure: 'x' }, { type: 'edited' })).toEqual(placed);
  });

  it('waits for a release given by the link to its page or by its id, as for one chosen', () => {
    const listed = { ...ALBUM_UNASKED, matches: [one] };
    const asking = albumLookupReducer(listed, { type: 'linkAsked' });
    expect(asking).toEqual({ ...ALBUM_UNASKED, matches: [one], looking: true });
    // A release group's editions come as a search's answers do, in place of them.
    const disc: AlbumMatch = { ...one, releaseId: 'b0fe63b8-32ba-444a-a6d3-e75470a0cc49', trackCount: 8 };
    expect(albumLookupReducer(asking, { type: 'found', current: true, matches: [disc, one] })).toEqual({
      ...ALBUM_UNASKED,
      matches: [disc, one],
    });
    // A release's tracks have placed: what it placed is said, and nothing is waited for.
    const placed = albumLookupReducer(asking, { type: 'placed', current: true, on: 154, of: 174 });
    expect(placed).toEqual({ ...ALBUM_UNASKED, placed: { on: 154, of: 174 } });
    expect(albumLookupReducer(asking, { type: 'placed', current: false, on: 154, of: 174 })).toBe(asking);
    // A release chosen before is waited for no longer.
    const choosing = albumLookupReducer(listed, { type: 'chose', releaseId: one.releaseId });
    expect(albumLookupReducer(choosing, { type: 'linkAsked' })).toEqual({ ...listed, looking: true });
  });

  it('says why what a link named could not be had, and keeps what was found for another to be chosen', () => {
    const asking = albumLookupReducer({ ...ALBUM_UNASKED, failure: 'past' }, { type: 'linkAsked' });
    expect(asking.failure).toBeNull();
    const failed = albumLookupReducer(asking, { type: 'failed', current: true, of: 'link', failure: 'not a link' });
    expect(failed).toEqual({ ...ALBUM_UNASKED, failure: 'not a link' });
    // The releases found before stay, as they do after the one chosen could not be had.
    const listed = albumLookupReducer({ ...ALBUM_UNASKED, matches: [one] }, { type: 'linkAsked' });
    expect(albumLookupReducer(listed, { type: 'failed', current: true, of: 'link', failure: 'not a link' })).toEqual({
      ...ALBUM_UNASKED,
      matches: [one],
      failure: 'not a link',
    });
    expect(albumLookupReducer(asking, { type: 'failed', current: false, of: 'link', failure: 'not a link' })).toBe(asking);
  });

  it('waits for nothing more once the releases are dismissed, while a lookup or a release given by hand is asked for', () => {
    // Dismissing the list ends the wait for an answer that would have replaced it.
    const asked = albumLookupReducer({ ...ALBUM_UNASKED, matches: [one] }, { type: 'asked' });
    expect(albumLookupReducer(asked, { type: 'dismissed' })).toEqual(ALBUM_UNASKED);
    const byLink = albumLookupReducer({ ...ALBUM_UNASKED, matches: [one] }, { type: 'linkAsked' });
    expect(albumLookupReducer(byLink, { type: 'dismissed' })).toEqual(ALBUM_UNASKED);
  });

  it('waits for no release once the releases are asked for again or dismissed', () => {
    const choosing = albumLookupReducer({ ...ALBUM_UNASKED, matches: [one] }, { type: 'chose', releaseId: one.releaseId });
    expect(albumLookupReducer(choosing, { type: 'asked' })).toEqual({ ...ALBUM_UNASKED, matches: [one], looking: true });
    expect(albumLookupReducer(choosing, { type: 'dismissed' })).toEqual(ALBUM_UNASKED);
  });

  it('forgets a failure that is past', () => {
    const failed = albumLookupReducer({ ...ALBUM_UNASKED, matches: [one] }, releasePlaced(0, 174));
    expect(failed).toEqual({ ...ALBUM_UNASKED, matches: [one], failure: NONE_ON_RELEASE });
    expect(albumLookupReducer(failed, { type: 'asked' }).failure).toBeNull();
    expect(albumLookupReducer(failed, { type: 'chose', releaseId: one.releaseId }).failure).toBeNull();
    expect(albumLookupReducer(failed, { type: 'dismissed' })).toEqual(ALBUM_UNASKED);
    // Asked again with nothing found before, an answer with releases in it is not a failure.
    const nothing = { ...ALBUM_UNASKED, failure: NO_ALBUM_FOUND };
    expect(albumLookupReducer(nothing, { type: 'asked' }).failure).toBeNull();
    expect(albumLookupReducer(nothing, { type: 'found', current: true, matches: [one] })).toEqual({ ...ALBUM_UNASKED, matches: [one] });
    // A search that cannot be had leaves nothing of the releases found before it.
    expect(albumLookupReducer({ ...ALBUM_UNASKED, matches: [one] }, { type: 'failed', current: true, of: 'search', failure: 'busy' })).toEqual({ ...ALBUM_UNASKED, failure: 'busy' });
  });
});

describe('albumName, albumCount', () => {
  const unsaid: PlaylistEntry = { ...entry(`${ALBUM}02 - Gustave`, 229), url: '', unavailableReason: 'SoundCloud would not say what this track is' };

  it('keep an album’s name to what the protocol carries, whole characters and with no blank at either end', () => {
    expect(albumName(`  ${ALBUM}\u00a0`)).toBe('Clair Obscur: Expedition 33 (Original Soundtrack)');
    expect(albumName('x'.repeat(600))).toBe('x'.repeat(500));
    // A character written as a pair is not cut in two.
    expect(Array.from(albumName('\u{1D11E}'.repeat(501)))).toHaveLength(500);
  });

  it('count the entries that can be had, and no more than the protocol carries', () => {
    expect(albumCount([numbered(1, 'Alicia', 171), unsaid, numbered(2, 'Gustave', 229)])).toBe(2);
    expect(albumCount([unsaid])).toBe(0);
    expect(albumCount(Array.from({ length: 600 }, (_, at) => numbered(at + 1, 'Alicia', 171)))).toBe(500);
  });

  it('say what a request holds, so that a form’s name and a long list are asked for as they are', () => {
    const many = Array.from({ length: 600 }, (_, at) => numbered(at + 1, 'Alicia', 171));
    const title = albumName('x'.repeat(600));
    expect(nativeRequestSchema.safeParse({ id: 1, type: 'lookupAlbum', title, trackCount: albumCount(many) }).success).toBe(true);
    expect(nativeRequestSchema.safeParse({ id: 1, type: 'lookupAlbum', title: 'x'.repeat(501), trackCount: 1 }).success).toBe(false);
    expect(nativeRequestSchema.safeParse({ id: 1, type: 'lookupAlbum', title: 'Album', trackCount: 501 }).success).toBe(false);
    expect(nativeRequestSchema.safeParse({ id: 1, type: 'lookupAlbum', title: '  ', trackCount: 1 }).success).toBe(false);
    // What comes back is bounded the same way.
    const full = release(Array.from({ length: 2000 }, (_, at) => track(`Track ${at}`, 100)));
    expect(albumReleaseSchema.safeParse(full).success).toBe(true);
    expect(albumReleaseSchema.safeParse({ ...full, tracks: [...full.tracks, track('One more', 100)] }).success).toBe(false);
    expect(albumReleaseSchema.safeParse({ ...full, tracks: [track('x'.repeat(501), 100)] }).success).toBe(false);
    expect(albumReleaseSchema.safeParse(release([], { title: 'x'.repeat(501) })).success).toBe(false);
  });
});
