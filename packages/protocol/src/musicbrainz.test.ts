import { describe, expect, it, vi } from 'vitest';

import type { AlbumMatch, AlbumRelease, TrackMeta } from './index';
import {
  appliedFromRelease,
  askMusicBrainz,
  describeOtherPage,
  likelyTrackOf,
  musicbrainzTarget,
  NO_EDITIONS,
  NOT_A_RELEASE_LINK,
  NOTHING_BY_ID,
} from './musicbrainz';

// What MusicBrainz answered on 2027-01-01 for Hakos Baelz's "Mirror Mirror": a
// title 2,872 releases share, two of them hers.
const RELEASE = 'b0fe63b8-32ba-444a-a6d3-e75470a0cc49';
const DISC = 'e58ae543-72e2-4a50-8cbf-6304f7d08594';
const GROUP = 'ade89697-f17a-4fef-a0fd-1913e21b2729';
const RECORDING = '11111111-2222-3333-4444-555555555555';
const ARTIST = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

const digital: AlbumRelease = {
  title: 'Mirror Mirror',
  year: 2026,
  albumArtists: 'Hakos Baelz',
  genres: [],
  cover: null,
  coverUrl: `https://coverartarchive.org/release/${RELEASE}/front`,
  tracks: [
    { title: 'HEADSHOT', artists: 'Hakos Baelz', lengthSec: 172 },
    { title: 'Diamond Spark!', artists: 'Hakos Baelz', lengthSec: 236 },
    { title: 'Our Tomorrow', artists: 'Hakos Baelz; Miori Celesta', lengthSec: 213 },
    { title: 'HEADSHOT (Instrumental)', artists: 'Hakos Baelz', lengthSec: 172 },
  ],
};

const editions: AlbumMatch[] = [
  { releaseId: RELEASE, releaseGroupId: GROUP, title: 'Mirror Mirror', artists: 'Hakos Baelz', year: 2026, releaseType: 'album', trackCount: 8 },
  { releaseId: DISC, releaseGroupId: GROUP, title: 'Mirror Mirror', artists: 'Hakos Baelz', year: null, releaseType: 'album', trackCount: 10 },
];

/** What the form has before anything was taken from the release. */
const blank: TrackMeta = {
  title: 'Hakos Baelz - Headshot',
  artist: 'Hakos Baelz',
  album: 'Mirror mirror',
  albumArtist: '',
  trackNumber: 1,
  year: 2025,
  genre: 'Pop',
};

describe('what a link or an id names on MusicBrainz', () => {
  it('names a release by the link to its page, with or without what follows the id there, and by the link to its track list', () => {
    for (const link of [
      `https://musicbrainz.org/release/${RELEASE}/mirror-mirror`,
      `https://musicbrainz.org/release/${RELEASE}`,
      `  musicbrainz.org/release/${RELEASE}  `,
      `https://musicbrainz.org/tracklist/${RELEASE}`,
      `http://test.musicbrainz.org/release/${RELEASE}?t=1#top`,
      `https://MUSICBRAINZ.ORG/release/B0FE63B8-32BA-444A-A6D3-E75470A0CC49`,
      `https://musicbrainz.org/ws/2/release/${RELEASE}`,
    ]) {
      expect(musicbrainzTarget(link), link).toEqual({ kind: 'release', id: RELEASE });
    }
  });

  it('names a release group by the link to its page', () => {
    expect(musicbrainzTarget(`https://musicbrainz.org/release-group/${GROUP}/mirror-mirror`)).toEqual({ kind: 'group', id: GROUP });
    expect(musicbrainzTarget(`https://musicbrainz.org/release-group/${GROUP}`)).toEqual({ kind: 'group', id: GROUP });
  });

  it('names nothing more than an id by an id on its own', () => {
    expect(musicbrainzTarget(RELEASE)).toEqual({ kind: 'id', id: RELEASE });
    expect(musicbrainzTarget(` ${GROUP.toUpperCase()} `)).toEqual({ kind: 'id', id: GROUP });
  });

  it('tells the page of a recording or of an artist apart, as each names no release', () => {
    expect(musicbrainzTarget(`https://musicbrainz.org/recording/${RECORDING}/headshot`)).toEqual({ kind: 'recording', id: RECORDING });
    expect(musicbrainzTarget(`https://musicbrainz.org/artist/${ARTIST}`)).toEqual({ kind: 'artist', id: ARTIST });
  });

  it('names nothing by another site, another page of MusicBrainz, words, or an id miswritten', () => {
    for (const said of [
      `https://example.com/release/${RELEASE}`,
      `https://musicbrainz.org/work/${RECORDING}`,
      `https://musicbrainz.org/label/${ARTIST}`,
      `https://musicbrainz.org/release/not-an-id`,
      `javascript:alert(1)`,
      `b0fe63b8-32ba-444a-a6d3-e75470a0cc4`,
      'mirror mirror',
      `HEADSHOT by Hakos Baelz ${RELEASE.slice(0, 8)}`,
      '',
      ' --- ',
    ]) {
      expect(musicbrainzTarget(said), said).toBeNull();
    }
  });
});

describe('asking for what a link or an id names', () => {
  const unknown = { code: 'not_found', message: 'MusicBrainz no longer knows that release.' };
  const busy = { code: 'unavailable', message: 'MusicBrainz is busy right now. Try again in a moment.' };
  const ask = (release: Promise<AlbumRelease> | ReturnType<typeof vi.fn>, group: Promise<AlbumMatch[]> | ReturnType<typeof vi.fn>) => ({
    release: vi.fn().mockResolvedValue(release) as never,
    group: vi.fn().mockResolvedValue(group) as never,
  });

  it('asks for a release by the link to its page, and for nothing else', async () => {
    const { release, group } = ask(Promise.resolve(digital), Promise.resolve(editions));
    expect(await askMusicBrainz(`https://musicbrainz.org/release/${RELEASE}/mirror-mirror`, { release, group })).toEqual({
      found: { release: digital },
    });
    expect(release).toHaveBeenCalledExactlyOnceWith(RELEASE);
    expect(group).not.toHaveBeenCalled();
  });

  it('asks for a release group by the link to its page, and offers its editions', async () => {
    const { release, group } = ask(Promise.resolve(digital), Promise.resolve(editions));
    expect(await askMusicBrainz(`https://musicbrainz.org/release-group/${GROUP}`, { release, group })).toEqual({ found: { editions } });
    expect(group).toHaveBeenCalledExactlyOnceWith(GROUP);
    expect(release).not.toHaveBeenCalled();
    // A group with no release listed says so.
    const none = ask(Promise.resolve(digital), Promise.resolve([]));
    expect(await askMusicBrainz(`https://musicbrainz.org/release-group/${GROUP}`, none)).toEqual({ failure: NO_EDITIONS });
  });

  it('tries an id on its own as a release, and stops there when it is one', async () => {
    const { release, group } = ask(Promise.resolve(digital), Promise.resolve(editions));
    expect(await askMusicBrainz(RELEASE, { release, group })).toEqual({ found: { release: digital } });
    expect(release).toHaveBeenCalledExactlyOnceWith(RELEASE);
    expect(group).not.toHaveBeenCalled();
  });

  it('tries it as a release group then, when MusicBrainz knows no release by it', async () => {
    const { release, group } = ask(Promise.reject(unknown), Promise.resolve(editions));
    expect(await askMusicBrainz(GROUP, { release, group })).toEqual({ found: { editions } });
    expect(release).toHaveBeenCalledExactlyOnceWith(GROUP);
    expect(group).toHaveBeenCalledExactlyOnceWith(GROUP);
  });

  it('says MusicBrainz knows neither when it knows neither, and says nothing else', async () => {
    const neither = ask(Promise.reject(unknown), Promise.resolve([]));
    expect(await askMusicBrainz(RECORDING, neither)).toEqual({ failure: NOTHING_BY_ID });
    expect(neither.group).toHaveBeenCalledExactlyOnceWith(RECORDING);
    const gone = ask(Promise.reject(unknown), Promise.reject(unknown));
    expect(await askMusicBrainz(RECORDING, gone)).toEqual({ failure: NOTHING_BY_ID });
  });

  it('does not go on from an ask that failed for any other reason, as it says nothing of the link', async () => {
    // MusicBrainz was too busy: nothing is asked of it by the release group.
    const { release, group } = ask(Promise.reject(busy), Promise.resolve(editions));
    await expect(askMusicBrainz(GROUP, { release, group })).rejects.toEqual(busy);
    expect(group).not.toHaveBeenCalled();
    // Known by no release, and too busy to be asked for a group.
    const later = ask(Promise.reject(unknown), Promise.reject(busy));
    await expect(askMusicBrainz(GROUP, later)).rejects.toEqual(busy);
    // A link to a release whose ask failed is thrown the same.
    const direct = ask(Promise.reject(busy), Promise.resolve(editions));
    await expect(askMusicBrainz(`https://musicbrainz.org/release/${RELEASE}`, direct)).rejects.toEqual(busy);
  });

  it('says in words what cannot be right in the link, and asks for nothing', async () => {
    const { release, group } = ask(Promise.resolve(digital), Promise.resolve(editions));
    expect(await askMusicBrainz(`https://musicbrainz.org/recording/${RECORDING}/headshot`, { release, group })).toEqual({
      failure: describeOtherPage('recording'),
    });
    expect(await askMusicBrainz(`https://musicbrainz.org/artist/${ARTIST}`, { release, group })).toEqual({
      failure: describeOtherPage('artist'),
    });
    expect(await askMusicBrainz('https://musicbrainz.org/work/' + RECORDING, { release, group })).toEqual({ failure: NOT_A_RELEASE_LINK });
    expect(await askMusicBrainz('https://www.youtube.com/watch?v=B0FE63B8', { release, group })).toEqual({ failure: NOT_A_RELEASE_LINK });
    expect(release).not.toHaveBeenCalled();
    expect(group).not.toHaveBeenCalled();
    expect(describeOtherPage('recording')).toContain('recording');
    expect(describeOtherPage('artist')).toContain('artist');
  });
});

describe('a track of a release fills the tags', () => {
  it("takes the title and the artists from the track, the album, its artists, the year and the genre from the release, and the track's place on it", () => {
    expect(appliedFromRelease(blank, digital, 2)).toEqual({
      title: 'Our Tomorrow',
      artist: 'Hakos Baelz; Miori Celesta',
      album: 'Mirror Mirror',
      albumArtist: 'Hakos Baelz',
      trackNumber: 3,
      year: 2026,
      // The release names no genre: the form keeps its own.
      genre: 'Pop',
    });
    // The first track is the first.
    expect(appliedFromRelease(blank, digital, 0).trackNumber).toBe(1);
    expect(appliedFromRelease(blank, { ...digital, genres: ['Pop', 'J-Pop'] }, 0).genre).toBe('Pop');
  });

  it('leaves what the release does not say as the form had it', () => {
    const silent: AlbumRelease = {
      title: '',
      year: null,
      albumArtists: '',
      genres: [],
      cover: null,
      coverUrl: null,
      tracks: [{ title: 'HEADSHOT', artists: '', lengthSec: 172 }],
    };
    expect(appliedFromRelease(blank, silent, 0)).toEqual({ ...blank, title: 'HEADSHOT', trackNumber: 1 });
    // An album that names no artist of its own is the track's.
    expect(appliedFromRelease(blank, { ...silent, tracks: [{ title: 'HEADSHOT', artists: 'Miori Celesta', lengthSec: 172 }] }, 0).albumArtist).toBe(
      'Miori Celesta',
    );
  });

  it('changes nothing for a track at no place on the release', () => {
    expect(appliedFromRelease(blank, digital, 4)).toBe(blank);
    expect(appliedFromRelease(blank, digital, -1)).toBe(blank);
  });
});

describe('which track of a release the video is', () => {
  it('is the one whose title is the video\'s written another way, accents aside', () => {
    expect(likelyTrackOf(digital, 'headshot!', 172)).toBe(0);
    expect(likelyTrackOf(digital, 'Hakos Baelz - Diamond Spark', 236)).toBe(1);
    const french: AlbumRelease = { ...digital, tracks: [{ title: 'Lumière à L’Aube', artists: 'Lorien Testard', lengthSec: 200 }] };
    expect(likelyTrackOf(french, 'Lumiere a L Aube', 201)).toBe(0);
  });

  it('is told from several with one title by the video, where the length tells of one only', () => {
    const twice: AlbumRelease = {
      ...digital,
      tracks: [
        { title: 'Intro', artists: 'A', lengthSec: 60 },
        { title: 'Intro', artists: 'B', lengthSec: 90 },
      ],
    };
    expect(likelyTrackOf(twice, 'INTRO', 62)).toBe(0);
    expect(likelyTrackOf(twice, 'INTRO', 75)).toBeNull();
    expect(likelyTrackOf(twice, 'INTRO', null)).toBeNull();
  });

  it('is the only one whose title says what the video, or the other way round', () => {
    // The track says "(Instrumental)".
    expect(likelyTrackOf(digital, 'HEADSHOT instrumental', null)).toBe(3);
    // Two tracks begin as the video's title does: nothing says which.
    const twice: AlbumRelease = {
      ...digital,
      tracks: [
        { title: 'HEADSHOT (Instrumental)', artists: 'A', lengthSec: 172 },
        { title: 'HEADSHOT (Live)', artists: 'A', lengthSec: 172 },
      ],
    };
    expect(likelyTrackOf(twice, 'HEADSHOT', 172)).toBeNull();
  });

  it('is the only one within five seconds of the video, where no title says', () => {
    expect(likelyTrackOf(digital, 'Some Other Video', 214)).toBe(2);
    expect(likelyTrackOf(digital, 'Some Other Video', 250)).toBeNull();
    // Two tracks are within five seconds of the video: nothing says which.
    expect(likelyTrackOf(digital, 'Some Other Video', 174)).toBeNull();
    expect(likelyTrackOf(digital, 'Some Other Video', null)).toBeNull();
  });

  it('is nothing when the video says no title', () => {
    expect(likelyTrackOf(digital, ' --- ', 172)).toBeNull();
    expect(likelyTrackOf(digital, '', 213)).toBeNull();
  });
});
