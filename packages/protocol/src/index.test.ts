import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import {
  IDS,
  CHROME_DEV_EXTENSION_ID,
  chromeExtensionIdSchema,
  enqueueItemSchema,
  isAlbumPlaylist,
  jobSchema,
  nativeEventSchema,
  nativeRequestSchema,
  nativeResponseSchema,
  originalArtistCandidateSchema,
  playlistChoice,
  playlistEntrySchema,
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
