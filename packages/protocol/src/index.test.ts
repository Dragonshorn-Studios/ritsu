import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import {
  IDS,
  CHROME_DEV_EXTENSION_ID,
  albumMatchSchema,
  albumReleaseSchema,
  chromeExtensionIdSchema,
  enqueueItemSchema,
  groupJobs,
  isAlbumPlaylist,
  isAvailable,
  jobSchema,
  nativeEventSchema,
  nativeRequestSchema,
  nativeResponseSchema,
  originalArtistCandidateSchema,
  playlistChoice,
  playlistEntrySchema,
  playlistInfoSchema,
  playlistSummary,
  pongSchema,
  probeResultSchema,
  releaseDetailsSchema,
  trackMatchSchema,
  trackMetaSchema,
  type PlaylistInfo,
  type ProbeResult,
} from './index';

const fixture = (name: string): unknown => JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8'));

describe('ids', () => {
  it('pins a valid Chrome development extension id', () => {
    expect(chromeExtensionIdSchema.safeParse(CHROME_DEV_EXTENSION_ID).success).toBe(true);
    expect(IDS.firefoxExtensionId).toMatch(/^[a-z0-9-]+@[a-z0-9.-]+$/);
    expect(IDS.hostName).toMatch(/^[a-z0-9]+(\.[a-z0-9_]+)+$/);
  });
});

describe('fixtures decode on the TypeScript side', () => {
  it('native requests', () => {
    const requests = fixture('native-requests.json') as unknown[];
    expect(requests.length).toBeGreaterThan(0);
    for (const request of requests) {
      expect(nativeRequestSchema.safeParse(request).success).toBe(true);
    }
  });

  it('native responses', () => {
    const responses = fixture('native-responses.json') as Array<{ id: number; ok: boolean; data?: unknown }>;
    for (const response of responses) {
      const parsed = nativeResponseSchema.safeParse(response);
      expect(parsed.success).toBe(true);
    }
    const first = responses[0];
    expect(first && pongSchema.safeParse(first.data).success).toBe(true);
    const jobs = responses[2]?.data;
    expect(Array.isArray(jobs) && jobs.every((job) => jobSchema.safeParse(job).success)).toBe(true);
    // The history answer is a list of jobs as well.
    const history = responses.find((response) => response.id === 7)?.data;
    expect(Array.isArray(history) && history.every((job) => jobSchema.safeParse(job).success)).toBe(true);
  });

  it('history takes a bounded list of links', () => {
    const urls = ['https://youtu.be/dQw4w9WgXcQ'];
    expect(nativeRequestSchema.safeParse({ id: 1, type: 'history', urls }).success).toBe(true);
    expect(nativeRequestSchema.safeParse({ id: 1, type: 'history', urls: [] }).success).toBe(false);
    expect(nativeRequestSchema.safeParse({ id: 1, type: 'history', urls: [''] }).success).toBe(false);
    expect(nativeRequestSchema.safeParse({ id: 1, type: 'history' }).success).toBe(false);
  });

  it('a download may say what the track is a cover of, or leave it to the titles', () => {
    const item = { url: 'https://youtu.be/dQw4w9WgXcQ', track: null };
    expect(enqueueItemSchema.safeParse(item).success).toBe(true);
    expect(enqueueItemSchema.safeParse({ ...item, cover: null }).success).toBe(true);
    const parsed = enqueueItemSchema.parse({ ...item, cover: { isCover: true, originalArtist: ' The Beatles ' } });
    expect(parsed.cover).toEqual({ isCover: true, originalArtist: 'The Beatles' });
    // Only a whole mark says anything.
    expect(enqueueItemSchema.safeParse({ ...item, cover: { isCover: true } }).success).toBe(false);
    expect(enqueueItemSchema.safeParse({ ...item, cover: { originalArtist: 'The Beatles' } }).success).toBe(false);
    // A download may say where its album cover is, in full, or say nothing.
    const coverUrl = 'https://coverartarchive.org/release/75886e2f-929f-4490-b1b1-bcf6ceec5714/front';
    expect(enqueueItemSchema.parse({ ...item, coverUrl }).coverUrl).toBe(coverUrl);
    expect(enqueueItemSchema.parse(item)).not.toHaveProperty('coverUrl');
  });

  it('an entry of a list may say where the album cover is and whether MusicBrainz placed it, once an album was looked up', () => {
    const entry = { url: 'https://youtu.be/x', title: 'T', channel: null, durationSec: null };
    const coverUrl = 'https://coverartarchive.org/release/75886e2f-929f-4490-b1b1-bcf6ceec5714/front';
    expect(playlistEntrySchema.parse({ ...entry, coverUrl, matched: true })).toMatchObject({ coverUrl, matched: true });
    // Left out by a review that looked nothing up, and by an app from before it.
    const plain = playlistEntrySchema.parse(entry);
    expect(plain).not.toHaveProperty('coverUrl');
    expect(plain).not.toHaveProperty('matched');
    expect(playlistEntrySchema.safeParse({ ...entry, coverUrl: '' }).success).toBe(false);
    expect(playlistEntrySchema.safeParse({ ...entry, matched: false }).success).toBe(false);
    expect(playlistEntrySchema.safeParse({ ...entry, matched: 'yes' }).success).toBe(false);
    // An entry that cannot be had cannot be marked as matched by an album lookup.
    expect(
      playlistEntrySchema.safeParse({ ...entry, url: '', unavailableReason: 'Go+ preview', matched: true }).success,
    ).toBe(false);
  });

  it('a download may name the batch its tracks are one of, and the jobs it comes back as say which they are of', () => {
    const requests = fixture('native-requests.json') as unknown[];
    const request = (id: number) => requests.find((entry) => (entry as { id: number }).id === id);
    // An album's tracks as the popup's review sends them: under the album's name.
    const album = nativeRequestSchema.parse(request(11));
    expect(album).toMatchObject({ type: 'enqueue', batchTitle: 'Soulhack' });
    expect(album.type === 'enqueue' && album.items.map((item) => item.track?.trackNumber)).toEqual([1, 2]);
    // Tracks sent one by one name no batch, as from an extension that predates the name.
    expect(nativeRequestSchema.parse(request(3))).not.toHaveProperty('batchTitle');
    // A name is said in 1 to 1000 characters, as it reads: one with nothing
    // but spaces in it is no name, and one with spaces around it is trimmed.
    const items = [{ url: 'https://youtu.be/x', track: null }];
    const named = (batchTitle: string) => nativeRequestSchema.safeParse({ id: 1, type: 'enqueue', items, batchTitle });
    expect(named('').success).toBe(false);
    expect(named('   ').success).toBe(false);
    expect(named('x'.repeat(1001)).success).toBe(false);
    expect(named('x'.repeat(1000)).success).toBe(true);
    expect(named('  Padded  ')).toMatchObject({ success: true, data: { batchTitle: 'Padded' } });

    // The jobs of the album come back as one batch: each says which, and its name.
    const responses = fixture('native-responses.json') as Array<{ id: number; data?: unknown }>;
    const jobs = (responses.find((response) => response.id === 12)?.data as unknown[]).map((job) => jobSchema.parse(job));
    expect(jobs.map((job) => [job.batchId, job.batchTitle, job.status])).toEqual([
      ['6d1b8f3e-2c4a-4b7e-9f0d-1a2b3c4d5e6f', 'Soulhack', 'done'],
      ['6d1b8f3e-2c4a-4b7e-9f0d-1a2b3c4d5e6f', 'Soulhack', 'failed'],
    ]);
    expect(groupJobs(jobs)).toMatchObject([{ kind: 'batch', title: 'Soulhack' }]);
  });

  it('asks MusicBrainz for a track, and then for the album of the match chosen', () => {
    expect(
      nativeRequestSchema.safeParse({ id: 9, type: 'lookup', title: 'Numb/Encore', artist: 'Linkin Park; Jay-Z', durationSec: 205 }).success,
    ).toBe(true);
    expect(nativeRequestSchema.safeParse({ id: 9, type: 'lookup', title: 'Numb/Encore' }).success).toBe(true);
    expect(nativeRequestSchema.safeParse({ id: 9, type: 'lookup', title: '  ' }).success).toBe(false);
    expect(nativeRequestSchema.safeParse({ id: 9, type: 'lookup', title: 'Numb/Encore', artist: '' }).success).toBe(true);
    expect(
      nativeRequestSchema.safeParse({ id: 10, type: 'lookupRelease', releaseId: 'a'.repeat(36), releaseGroupId: 'b'.repeat(36) }).success,
    ).toBe(true);
    expect(nativeRequestSchema.safeParse({ id: 10, type: 'lookupRelease', releaseId: 'a'.repeat(36) }).success).toBe(true);
    expect(nativeRequestSchema.safeParse({ id: 10, type: 'lookupRelease' }).success).toBe(false);
  });

  it('asks MusicBrainz for the releases an album may be, and then for the tracks of the one chosen', () => {
    const asked = { id: 12, type: 'lookupAlbum', title: 'Clair Obscur: Expedition 33 (Original Soundtrack)', trackCount: 174 };
    expect(nativeRequestSchema.safeParse(asked).success).toBe(true);
    // The album is named as it reads, and how many tracks the list has is said, up to one list's worth.
    expect(nativeRequestSchema.safeParse({ ...asked, title: '  ' }).success).toBe(false);
    expect(nativeRequestSchema.safeParse({ id: 12, type: 'lookupAlbum', title: 'Album' }).success).toBe(false);
    expect(nativeRequestSchema.safeParse({ ...asked, trackCount: 501 }).success).toBe(false);
    expect(nativeRequestSchema.safeParse({ ...asked, trackCount: 0 }).success).toBe(true);
    expect(nativeRequestSchema.safeParse({ id: 13, type: 'lookupAlbumRelease', releaseId: 'a'.repeat(36), releaseGroupId: 'b'.repeat(36) }).success).toBe(true);
    expect(nativeRequestSchema.safeParse({ id: 13, type: 'lookupAlbumRelease', releaseId: 'a'.repeat(36) }).success).toBe(true);
    expect(nativeRequestSchema.safeParse({ id: 13, type: 'lookupAlbumRelease' }).success).toBe(false);
  });

  it("an album's answer decodes as what a review fills a list from", () => {
    const responses = fixture('native-responses.json') as Array<{ id: number; data?: unknown }>;
    const data = (id: number): unknown => responses.find((response) => response.id === id)?.data;

    const found = z.array(albumMatchSchema).parse(data(13));
    expect(found.map((match) => [match.title, match.trackCount, match.releaseType])).toEqual([
      ['Clair Obscur: Expedition 33 (Original Soundtrack)', 179, 'album'],
      ['Clair Obscur: Expedition 33: Original Soundtrack', 154, 'album'],
      ['Clair Obscur: Expedition 33: Original Soundtrack (Gustave Edition)', 4, 'ep'],
    ]);
    expect(found[0]).toMatchObject({ releaseId: '280a40fe-dd69-4b09-ad01-1290e0eeb8f8', artists: 'Lorien Testard; Alice Duport-Percier', year: 2026 });
    expect(albumMatchSchema.safeParse({ ...found[0], releaseType: 'lp' }).success).toBe(false);
    expect(albumMatchSchema.safeParse({ ...found[0], trackCount: -1 }).success).toBe(false);
    expect(albumMatchSchema.safeParse({ ...found[0], trackCount: null }).success).toBe(true);

    const album = albumReleaseSchema.parse(data(14));
    expect(album).toMatchObject({
      title: 'Clair Obscur: Expedition 33: Original Soundtrack',
      year: 2025,
      albumArtists: 'Lorien Testard',
      genres: ['Soundtrack'],
      cover: null,
      coverUrl: 'https://coverartarchive.org/release/e07a1cd6-c286-4f81-a770-5cbcdb57f370/front',
    });
    expect(album.tracks.map((track) => track.title)).toEqual(['Alicia', 'Gustave', 'Lumière']);
    // A track may say nothing of its length, but has a title.
    expect(album.tracks[2]!.lengthSec).toBeNull();
    expect(albumReleaseSchema.safeParse({ ...album, tracks: [{ title: '', artists: '', lengthSec: null }] }).success).toBe(false);
    expect(albumReleaseSchema.safeParse({ ...album, tracks: [{ title: 'Untitled', artists: '', lengthSec: null }] }).success).toBe(true);
  });

  it("a lookup's answer decodes as what a form fills itself from", () => {
    const responses = fixture('native-responses.json') as Array<{ id: number; data?: unknown }>;
    const data = (id: number): unknown => responses.find((response) => response.id === id)?.data;

    const found = z.array(trackMatchSchema).parse(data(10));
    expect(found.map((match) => match.title)).toEqual(['Numb / Encore', 'Numb/Encore (live version)']);
    expect(found[0]).toMatchObject({
      artists: 'Jay-Z; Linkin Park',
      album: 'MTV Ultimate Mash-Ups Presents: Collision Course',
      releaseType: 'ep',
      year: 2004,
      trackNumber: 4,
      trackCount: 7,
      lengthSec: 205,
      score: 81,
    });
    expect(trackMatchSchema.safeParse({ ...found[0], releaseType: 'lp' }).success).toBe(false);
    expect(trackMatchSchema.safeParse({ ...found[0], score: 101 }).success).toBe(false);

    expect(releaseDetailsSchema.parse(data(11))).toEqual({
      albumArtists: 'Linkin Park',
      genres: ['Alternative metal', 'Nu metal'],
      cover: 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD',
      coverUrl: 'https://coverartarchive.org/release/75886e2f-929f-4490-b1b1-bcf6ceec5714/front',
    });
    // An album with no cover, or that names no artists, says so with nulls and an empty list.
    expect(releaseDetailsSchema.safeParse({ albumArtists: '', genres: [], cover: null, coverUrl: null }).success).toBe(true);
  });

  it('asks after the original artist of a named song', () => {
    expect(nativeRequestSchema.safeParse({ id: 8, type: 'findOriginal', title: 'Here We Go' }).success).toBe(true);
    expect(nativeRequestSchema.safeParse({ id: 8, type: 'findOriginal', title: '  ' }).success).toBe(false);
    expect(nativeRequestSchema.safeParse({ id: 8, type: 'findOriginal' }).success).toBe(false);
    const candidate = { artist: 'The Beatles', title: 'The Beatles - Here We Go (Official Video)', channel: 'The Beatles' };
    expect(originalArtistCandidateSchema.safeParse(candidate).success).toBe(true);
    expect(originalArtistCandidateSchema.safeParse({ ...candidate, channel: null }).success).toBe(true);
    expect(originalArtistCandidateSchema.safeParse({ ...candidate, artist: '' }).success).toBe(false);
  });

  it('probe results', () => {
    expect(probeResultSchema.safeParse(fixture('probe-track.json')).success).toBe(true);
    expect(probeResultSchema.safeParse(fixture('probe-playlist.json')).success).toBe(true);
    expect(probeResultSchema.safeParse(fixture('probe-cover.json')).success).toBe(true);
    // From SoundCloud: a track and a set, as the app answered on 2026-12-23.
    expect(probeResultSchema.safeParse(fixture('probe-soundcloud-track.json')).success).toBe(true);
    expect(probeResultSchema.safeParse(fixture('probe-soundcloud-set.json')).success).toBe(true);
  });

  it('a SoundCloud track answers at its own address, with its artwork and the year of its release', () => {
    const probe = probeResultSchema.parse(fixture('probe-soundcloud-track.json'));
    expect(probe).toMatchObject({
      kind: 'track',
      url: 'https://soundcloud.com/forss/flickermood',
      videoId: '293',
      title: 'Flickermood',
      track: { artist: 'Forss', year: 2003, genre: 'Electronic', album: '' },
      durationSec: 214,
      thumbnail: 'https://i1.sndcdn.com/artworks-000067273316-smsiqx-original.jpg',
      channel: 'Forss',
    });
  });

  it('a SoundCloud set comes as an album, each track at its own address with its artwork', () => {
    const set = probeResultSchema.parse(fixture('probe-soundcloud-set.json'));
    expect(set.kind).toBe('playlist');
    if (set.kind !== 'playlist') throw new Error('not a playlist');
    expect(set).toMatchObject({ url: 'https://soundcloud.com/forss/sets/soulhack', title: 'Soulhack', count: 11, truncated: false, albumType: 'album' });
    expect(set.entries).toHaveLength(11);
    expect(set.entries[0]).toMatchObject({
      url: 'https://soundcloud.com/forss/city-ports',
      title: 'City Ports',
      channel: 'Forss',
      durationSec: 142,
      thumbnail: 'https://i1.sndcdn.com/artworks-000067273298-mjh4vb-original.jpg',
      track: { album: 'Soulhack', albumArtist: 'Forss', year: 2003, genre: 'Electronic' },
    });
    // Every one of them can be had, and says nothing of not being able to.
    for (const entry of set.entries) {
      expect(entry).not.toHaveProperty('unavailableReason');
      expect(entry.thumbnail).toMatch(/^https:\/\/i1\.sndcdn\.com\/artworks-/);
    }
    expect(isAlbumPlaylist(set)).toBe(true);
    expect(playlistSummary(set)).toBe('11 tracks, ready to check before anything is downloaded.');
    expect(playlistChoice(set)?.whole).toBe('Download album (11)');
  });

  it('an entry that cannot be had says why, and is counted apart', () => {
    const set = fixture('probe-soundcloud-set.json') as PlaylistInfo;
    const unsaid = { ...set.entries[1]!, url: '', track: undefined, unavailableReason: 'SoundCloud would not say what this track is' };
    const torn = { ...set, count: 3, entries: [set.entries[0]!, unsaid, set.entries[2]!] };
    expect(playlistInfoSchema.safeParse(torn).success).toBe(true);
    expect(playlistInfoSchema.parse(torn).entries[1]?.unavailableReason).toBe('SoundCloud would not say what this track is');
    // A current app's entry that can be had carries no such word; one that says
    // outright that nothing is withheld reads as the same.
    expect(playlistEntrySchema.parse(set.entries[0]).unavailableReason).toBeUndefined();
    expect(playlistEntrySchema.parse({ ...set.entries[0], unavailableReason: null }).unavailableReason).toBeNull();
    expect(isAvailable(playlistEntrySchema.parse({ ...set.entries[0], unavailableReason: null }))).toBe(true);

    expect(playlistSummary(torn)).toBe('3 tracks, 1 of which cannot be downloaded, ready to check before anything is downloaded.');
    expect(playlistSummary({ ...torn, entries: [unsaid, unsaid] })).toBe(
      '3 tracks, 2 of which cannot be downloaded, ready to check before anything is downloaded.',
    );
    // Only the ones that can be had are offered.
    expect(playlistChoice(torn)?.whole).toBe('Download album (2)');
    // And a long one, cut at what the app reads.
    expect(playlistSummary({ ...set, count: 73, truncated: true })).toBe(
      '73 tracks; only the first 11 are on offer, ready to check before anything is downloaded.',
    );
    // Both at once: a long one with tracks that cannot be had among those on offer.
    const longTorn = { ...torn, count: 73, truncated: true };
    expect(playlistSummary(longTorn)).toBe(
      '73 tracks; only the first 3 are on offer, 1 of which cannot be downloaded, ready to check before anything is downloaded.',
    );
    expect(playlistChoice(longTorn)?.whole).toBe('Download album (2)');
  });

  it('tells a SoundCloud set by what SoundCloud calls it, and a YouTube one by its address', () => {
    const set = { url: 'https://soundcloud.com/forss/sets/soulhack', albumType: 'album' } as PlaylistInfo;
    expect(isAlbumPlaylist(set)).toBe(true);
    expect(isAlbumPlaylist({ ...set, albumType: 'ep' })).toBe(true);
    // A playlist of someone's favourites is no album, whatever its address.
    expect(isAlbumPlaylist({ ...set, albumType: 'playlist' })).toBe(false);
    // Nothing said: the address decides, as for a YouTube playlist.
    expect(isAlbumPlaylist({ url: 'https://soundcloud.com/forss/sets/soulhack' } as PlaylistInfo)).toBe(false);
    expect(isAlbumPlaylist({ url: 'https://www.youtube.com/playlist?list=OLAK5uy_abc' } as PlaylistInfo)).toBe(true);
  });

  it('takes an entry with no address only when it says why it cannot be had', () => {
    const set = fixture('probe-soundcloud-set.json') as PlaylistInfo;
    const canBeHad = set.entries[0]!;
    // An address with nothing after it is no address: it cannot be had, and must say so.
    expect(playlistEntrySchema.safeParse({ ...canBeHad, url: '' }).success).toBe(false);
    expect(playlistEntrySchema.safeParse({ ...canBeHad, url: '  ' }).success).toBe(false);
    // A reason with nothing in it is no reason, on a track that has an
    // address as on one that has none.
    expect(playlistEntrySchema.safeParse({ ...canBeHad, unavailableReason: '' }).success).toBe(false);
    expect(
      playlistEntrySchema.safeParse({ ...canBeHad, url: '', unavailableReason: '' }).success,
    ).toBe(false);
    // Said as absent or as null, a track that can be had is one.
    expect(playlistEntrySchema.parse({ ...canBeHad, unavailableReason: null }).unavailableReason).toBeNull();
    expect(playlistEntrySchema.safeParse({ ...canBeHad, url: '', unavailableReason: 'SoundCloud would not say what this track is' }).success).toBe(true);
  });

  it('takes from SoundCloud only the words it calls a set by', () => {
    const set = fixture('probe-soundcloud-set.json') as PlaylistInfo;
    for (const albumType of ['album', 'ep', 'playlist']) {
      expect(playlistInfoSchema.parse({ ...set, albumType }).albumType).toBe(albumType);
    }
    // Said as absent or as null, as an older app or another sender may.
    expect(playlistInfoSchema.parse(set).albumType).toBe('album');
    expect(playlistInfoSchema.parse({ ...set, albumType: undefined }).albumType).toBeUndefined();
    expect(playlistInfoSchema.parse({ ...set, albumType: null }).albumType).toBeNull();
    // A word that is none of them is not passed on as one.
    expect(playlistInfoSchema.safeParse({ ...set, albumType: 'compilation' }).success).toBe(false);
  });

  it('names a SoundCloud track’s set beside it without the set being read', () => {
    const track = probeResultSchema.parse(fixture('probe-soundcloud-track-in-set.json'));
    expect(track).toMatchObject({
      kind: 'track',
      url: 'https://soundcloud.com/forss/city-ports',
      setBeside: 'https://soundcloud.com/forss/sets/soulhack',
    });
    // The set is not read with the track, and no playlist is offered beside it.
    expect(track.kind === 'track' && track.playlist).toBeNull();
    // From an app that predates it, nothing is named.
    const alone = probeResultSchema.parse(fixture('probe-soundcloud-track.json'));
    expect(alone.kind === 'track' && alone.setBeside).toBeUndefined();
  });

  it('says which sites the app knows, when it says', () => {
    const pong = { version: '0.1.11', accent: '#0078d4', dev: false };
    expect(pongSchema.parse({ ...pong, sites: ['youtube', 'soundcloud'] }).sites).toEqual(['youtube', 'soundcloud']);
    // An app from before the sites were named says nothing of them, and still answers.
    expect(pongSchema.parse(pong).sites).toBeUndefined();
    expect(pongSchema.safeParse({ ...pong, sites: 'soundcloud' }).success).toBe(false);
  });

  it('carries what a title says about a cover, and nothing when it says nothing', () => {
    const coverOf = (probe: ProbeResult) => (probe.kind === 'track' ? probe.cover : undefined);
    expect(coverOf(probeResultSchema.parse(fixture('probe-cover.json')))).toEqual({ originalArtist: 'The Beatles' });
    // An answer from an app from before the hint has none...
    expect(coverOf(probeResultSchema.parse(fixture('probe-track.json')))).toBeUndefined();
    // ...and so has one that says outright that the song is not a cover.
    expect(coverOf(probeResultSchema.parse({ ...(fixture('probe-track.json') as object), cover: null }))).toBeNull();
    // A cover whose title names nobody is still a cover.
    const unnamed = { ...(fixture('probe-cover.json') as object), cover: { originalArtist: null } };
    expect(coverOf(probeResultSchema.parse(unnamed))).toEqual({ originalArtist: null });

    const responses = fixture('native-responses.json') as Array<{ id: number; data?: unknown }>;
    const jobs = (id: number) => (responses.find((response) => response.id === id)?.data as unknown[]).map((job) => jobSchema.parse(job));
    // A job says it too, so that the popup can say so for a video already in the library.
    expect(jobs(8)[0]?.cover).toEqual({ originalArtist: 'The Beatles' });
    expect(jobs(3)[0]?.cover).toBeUndefined();
    // And so does a playlist entry, which is checked before anything is downloaded.
    expect(playlistEntrySchema.safeParse({ url: 'https://youtu.be/x', title: 'Song (Cover)', channel: null, durationSec: null, cover: { originalArtist: null } }).success).toBe(true);
  });

  it('a playlist entry without tags reads as an older app wrote it', () => {
    const playlist = fixture('probe-playlist.json') as { entries: Array<Record<string, unknown>> };
    const [withTags, without] = playlist.entries;
    // The fixture's entries carry tags (a current app's answer)...
    expect(playlistEntrySchema.safeParse(withTags).success).toBe(true);
    // ...and an entry without them (an older app's answer) reads too, with the tags simply absent.
    const parsed = playlistEntrySchema.safeParse({ ...without, track: undefined });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.track).toBeUndefined();
    }
    expect(playlistEntrySchema.safeParse({ ...without, track: null }).success).toBe(true);
  });

  it('a video carries the playlist its link named, beside it and whole', () => {
    const track = fixture('probe-track.json') as Record<string, unknown>;
    const playlist = fixture('probe-playlist.json');
    // A fixture from before links carried playlists still reads.
    expect(probeResultSchema.safeParse(track).success).toBe(true);
    expect(probeResultSchema.safeParse({ ...track, playlist: null }).success).toBe(true);
    const parsed = probeResultSchema.safeParse({ ...track, playlist });
    expect(parsed.success).toBe(true);
    if (parsed.success && parsed.data.kind === 'track') {
      expect(parsed.data.playlist?.title).toBe('Example playlist');
      expect(parsed.data.playlist?.entries).toHaveLength(2);
    }
    // The playlist itself keeps its shape, with the kind beside its own fields.
    expect(probeResultSchema.safeParse({ ...playlist, kind: 'nonsense' }).success).toBe(false);
  });

  it('tells an album from any other playlist', () => {
    const album = { url: 'https://www.youtube.com/playlist?list=OLAK5uy_kGs7M2gVjUJtpQZncZvMUoAtgTCej_WYU' };
    const mix = { url: 'https://www.youtube.com/playlist?list=RDhglIP9J1wSQ' };
    expect(isAlbumPlaylist(album as PlaylistInfo)).toBe(true);
    expect(isAlbumPlaylist(mix as PlaylistInfo)).toBe(false);
    expect(isAlbumPlaylist(null)).toBe(false);
    expect(isAlbumPlaylist(undefined)).toBe(false);
  });

  it('says when only the first videos of a long playlist are on offer', () => {
    const playlist = fixture('probe-playlist.json') as PlaylistInfo;
    expect(playlistSummary(playlist)).toBe('2 videos, ready to check before anything is downloaded.');
    expect(playlistSummary({ ...playlist, count: 625, truncated: true })).toBe(
      '625 videos; only the first 2 are on offer, ready to check before anything is downloaded.',
    );
  });

  it('offers the playlist beside a video, with the video as the main choice unless it is an album', () => {
    const mix = fixture('probe-playlist.json') as PlaylistInfo;
    expect(playlistChoice(mix)).toEqual({
      album: false,
      whole: 'Download playlist (2)',
      video: 'Download MP3',
      primary: 'video',
    });
    const album: PlaylistInfo = {
      ...mix,
      url: 'https://www.youtube.com/playlist?list=OLAK5uy_kGs7M2gVjUJtpQZncZvMUoAtgTCej_WYU',
    };
    expect(playlistChoice(album)).toEqual({
      album: true,
      whole: 'Download album (2)',
      video: 'Just this video',
      primary: 'playlist',
    });
    // A video alone offers no playlist.
    expect(playlistChoice(null)).toBeNull();
    expect(playlistChoice(undefined)).toBeNull();
  });

  it('jobs events', () => {
    const job = (fixture('native-responses.json') as Array<{ data?: unknown }>)[2]?.data;
    expect(nativeEventSchema.safeParse({ event: 'jobs', data: job }).success).toBe(true);
  });

  it('a job says where its file is once it was looked for', () => {
    const responses = fixture('native-responses.json') as Array<{ id: number; data?: unknown }>;
    const jobs = (id: number) => (responses.find((response) => response.id === id)?.data as unknown[]).map((job) => jobSchema.parse(job));
    const [followed, gone] = jobs(9);
    expect(followed?.fileLocation).toBe('moved');
    expect(followed?.movedTo).toBe(
      'C:\\Users\\me\\Music\\Rick Astley\\Whenever You Need Somebody\\01 Rick Astley - Never Gonna Give You Up.mp3',
    );
    expect(gone?.fileLocation).toBe('missing');
    expect(gone?.movedTo).toBeUndefined();
    // A job that was not looked for says nothing about it, as from an app that does not look.
    expect(jobs(3)[0]?.fileLocation).toBeUndefined();
    expect(jobs(3)[0]?.movedTo).toBeUndefined();
    // And there are only the three places there are.
    expect(jobSchema.safeParse({ ...jobs(9)[0], fileLocation: 'elsewhere' }).success).toBe(false);
  });
});

describe('track meta validation', () => {
  it('trims and rejects empty titles', () => {
    const parsed = trackMetaSchema.parse({
      title: '  Song  ',
      artist: 'Artist',
      album: '',
      albumArtist: '',
      trackNumber: null,
      year: null,
      genre: '',
    });
    expect(parsed.title).toBe('Song');
    expect(trackMetaSchema.safeParse({ ...parsed, title: '   ' }).success).toBe(false);
  });
});
