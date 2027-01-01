// Shared contract between the Ritsu app (Rust), its desktop UI and the browser
// extension. Everything crosses a boundary as camelCase JSON, so these shapes
// are mirrored by hand in `crates/ritsu-core/src/model.rs`; the fixtures in
// `../fixtures` are decoded by tests on both sides to keep them in step.
import { z } from 'zod';

import ids from '../ids.json';

// The desktop window and extension pages forbid `eval`, which is what
// zod's compiled fast path runs on. The plain interpreter is used everywhere,
// so validation never depends on a fallback.
z.config({ jitless: true });

export const IDS = ids as {
  readonly tauriIdentifier: string;
  readonly hostName: string;
  readonly pipeName: string;
  readonly firefoxExtensionId: string;
  readonly chromeDevExtensionId: string;
};

export const NATIVE_HOST_NAME = IDS.hostName;
export const FIREFOX_EXTENSION_ID = IDS.firefoxExtensionId;
export const CHROME_DEV_EXTENSION_ID = IDS.chromeDevExtensionId;

/** A Chrome extension id: 32 characters from `a` to `p`. */
export const chromeExtensionIdSchema = z.string().regex(/^[a-p]{32}$/);

// ---------------------------------------------------------------------------
// Domain types
// ---------------------------------------------------------------------------

export const trackMetaSchema = z.object({
  title: z.string().trim().min(1).max(500),
  artist: z.string().trim().min(1).max(500),
  album: z.string().trim().max(500),
  albumArtist: z.string().trim().max(500),
  trackNumber: z.number().int().nonnegative().max(9999).nullable(),
  year: z.number().int().min(0).max(9999).nullable(),
  genre: z.string().trim().max(200),
});
export type TrackMeta = z.infer<typeof trackMetaSchema>;

/**
 * What the titles say about the song being a cover of someone else's, or
 * what someone confirmed about it: a hint for whoever is about to download.
 * The app works it out from the titles, and keeps it in step with them;
 * a mark sent back with the download ([`coverAsked`](./cover)) takes their place.
 */
export const coverHintSchema = z.object({
  /** Whom the song was originally by, when it is known. */
  originalArtist: z.string().trim().max(500).nullable(),
});
export type CoverHint = z.infer<typeof coverHintSchema>;

/**
 * What someone says about a track being a cover of someone else's song, as
 * a download form or the tag editor lets them. It is written to the file as
 * it stands: the `CR` genre keyword when it is a cover, and `TOPE`, the
 * original artist, when one is named.
 */
export const coverMarkSchema = z.object({
  isCover: z.boolean(),
  /** Whom the song was originally by; empty when it is not known. */
  originalArtist: z.string().trim().max(500),
});
export type CoverMark = z.infer<typeof coverMarkSchema>;

/** A video of a song, as a candidate for whom it was originally by. */
export const originalArtistCandidateSchema = z.object({
  /** The artist, as the video's title or channel names them. */
  artist: z.string().trim().min(1).max(500),
  /** The video's title, to tell one candidate from another. */
  title: z.string().max(1000),
  channel: z.string().max(500).nullable(),
});
export type OriginalArtistCandidate = z.infer<typeof originalArtistCandidateSchema>;

export const jobStatusSchema = z.enum([
  'queued',
  'probing',
  'downloading',
  'tagging',
  'done',
  'failed',
  'cancelled',
]);
export type JobStatus = z.infer<typeof jobStatusSchema>;

export const jobSourceSchema = z.enum(['app', 'extension']);

export const jobSchema = z.object({
  id: z.number().int().positive(),
  url: z.string().max(4000),
  /**
   * The id the site gives the track: a YouTube video's id, which spells out
   * its address on its own. A SoundCloud track's number is kept by no job, as
   * it only tells tracks apart; it is empty for one.
   */
  videoId: z.string().max(200),
  /** The track's own title, kept for display. */
  title: z.string().max(1000),
  track: trackMetaSchema,
  /**
   * What the titles say, or what someone confirmed, about the track being a
   * cover. Absent when neither says so, and from an app too old to say.
   */
  cover: coverHintSchema.nullish(),
  status: jobStatusSchema,
  /** Fraction of the download finished, 0..1. */
  progress: z.number().min(0).max(1),
  speedBps: z.number().nonnegative().nullable(),
  etaSec: z.number().nonnegative().nullable(),
  error: z.string().nullable(),
  /** Path of the finished file, relative to the library folder. */
  filePath: z.string().nullable(),
  /**
   * Where the file is now, when something other than Ritsu has moved it out
   * of the music folder — a player filing it into its own library, as
   * MediaMonkey does: an absolute path, as the player's library names it.
   * `filePath` then says where it was filed at first. Left out while the file
   * is in the music folder or nowhere to be found, and from an app that does
   * not look for moved files.
   */
  movedTo: z.string().max(4000).optional(),
  /**
   * Which of the three places the finished file is in: the music folder,
   * somewhere else (see `movedTo`), or nowhere Ritsu can find it. Set only on
   * a job whose file was looked for; absent otherwise, and from an app that
   * does not look.
   */
  fileLocation: z.enum(['folder', 'moved', 'missing']).optional(),
  source: jobSourceSchema,
  /**
   * The batch a download is one of, when it was queued with others under one
   * name, as an album's or a playlist's tracks are. What the queue groups by.
   */
  batchId: z.string().nullable(),
  /** What that batch is called, as whoever queued it named it. */
  batchTitle: z.string().nullable(),
  thumbnail: z.string().nullable(),
  durationSec: z.number().nonnegative().nullable(),
  /** Unix timestamps, in seconds. */
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  finishedAt: z.number().int().nullable(),
  /**
   * Seconds left in a YouTube slow-mode pause before this queued job starts.
   * Absent otherwise, and from an app that predates slow mode.
   */
  waitSec: z.number().int().nonnegative().max(3600).optional(),
});
export type Job = z.infer<typeof jobSchema>;

export const playlistEntrySchema = z
  .object({
    url: z.string().max(4000),
    title: z.string().max(1000),
    channel: z.string().max(500).nullable(),
    durationSec: z.number().nonnegative().nullable(),
    /**
     * What Ritsu would tag the track with going by its title alone. The app
     * fills it in for every entry it lists, so that the tags can be checked
     * before anything is downloaded; sent back, they are what gets downloaded
     * with, and the track is not looked up again. Read as absent from an app
     * that predates it.
     */
    track: trackMetaSchema.nullish(),
    /**
     * What a YouTube video's title says about the track being a cover. Absent
     * when it does not say so, and from an app too old to say.
     */
    cover: coverHintSchema.nullish(),
    /**
     * Where the picture of the track is, when the listing knows: the artwork of
     * a SoundCloud track, which is the cover its file is given. Absent when it
     * is unknown, and from an app that predates it.
     */
    thumbnail: z.string().max(2000).nullish(),
    /**
     * Why the track cannot be downloaded, when it cannot: SoundCloud offers
     * only a preview of a track that needs Go+, and cannot always say what a
     * track of a set is. Such an entry is shown and left out of a download,
     * and comes with no address. Absent when the track can be had, and from an
     * app that predates it.
     */
    unavailableReason: z.string().min(1).max(500).nullish(),
    /**
     * Where the whole album cover is, on the Cover Art Archive, to go into
     * the file in place of the video's thumbnail: what a review sets once an
     * album was looked up on MusicBrainz. Absent otherwise, and read as
     * absent from an app that predates it.
     */
    coverUrl: z.string().min(1).max(2000).optional(),
    /**
     * Whether an album lookup on MusicBrainz placed this entry on the release
     * chosen: what a review sets once an album was looked up. Absent otherwise,
     * and read as absent from an app that predates it.
     */
    matched: z.literal(true).optional(),
  })
  .refine((entry) => entry.url.trim() !== '' || Boolean(entry.unavailableReason), {
    message: 'An entry with no address says why it cannot be had.',
  })
  .refine((entry) => entry.matched !== true || !entry.unavailableReason, {
    message: 'An entry that cannot be had cannot be matched by an album lookup.',
  });
export type PlaylistEntry = z.infer<typeof playlistEntrySchema>;

/** A playlist as the app read it. */
export const playlistInfoSchema = z.object({
  url: z.string().max(4000),
  title: z.string().max(1000),
  count: z.number().int().nonnegative(),
  /** True when `entries` was capped and holds fewer items than `count`. */
  truncated: z.boolean(),
  entries: z.array(playlistEntrySchema).max(500),
  /**
   * What SoundCloud calls one of its sets: an album, an EP or a playlist. A
   * form makes the set an album's worth of tags from the first two and not the
   * third. Absent for a YouTube playlist, whose address says what it is, when
   * SoundCloud says nothing Ritsu knows, and from an app that predates it.
   */
  albumType: z.enum(['album', 'ep', 'playlist']).nullish(),
});
export type PlaylistInfo = z.infer<typeof playlistInfoSchema>;

export const probeResultSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('track'),
    url: z.string().max(4000),
    /**
     * The id the site gives the track: a YouTube video's id, which a job
     * keeps; or a SoundCloud track's number there, which no job keeps, as it
     * only tells tracks apart.
     */
    videoId: z.string().max(200),
    title: z.string().max(1000),
    track: trackMetaSchema,
    /**
     * What the video's title says about the track being a cover. Absent when
     * it does not say so, and from an app too old to say.
     */
    cover: coverHintSchema.nullish(),
    durationSec: z.number().nonnegative().nullable(),
    thumbnail: z.string().max(2000).nullable(),
    channel: z.string().max(500).nullable(),
    /**
     * The playlist the link named besides the video, when it named one: a
     * link to a video inside a playlist offers both to download. Null for a
     * link to a video alone, and when the playlist could not be read.
     */
    playlist: playlistInfoSchema.nullish(),
    /**
     * The address of the SoundCloud set a track was opened from, when the link
     * named one. The set is not read with the track, which would cost three
     * requests of SoundCloud for each of the set's tracks; it is looked up at
     * this address when asked for. Absent for a track alone, and from an app
     * that predates it.
     */
    setBeside: z.string().max(2000).nullish(),
  }),
  z.object({ kind: z.literal('playlist') }).extend(playlistInfoSchema.shape),
]);
export type ProbeResult = z.infer<typeof probeResultSchema>;
export type PlaylistProbe = Extract<ProbeResult, { kind: 'playlist' }>;

export const enqueueItemSchema = z.object({
  url: z.string().min(1).max(4000),
  /** Pass `null` to let the app derive the tags from the video's metadata. */
  track: trackMetaSchema.nullable(),
  /**
   * What the caller says about the track being a cover, which wins over what
   * the titles say when the file is written. Left out, the app works it out
   * from them.
   */
  cover: coverMarkSchema.nullable().optional(),
  /** What the caller already knows about the video. Spares the app a lookup. */
  title: z.string().max(1000).optional(),
  thumbnail: z.string().max(2000).nullable().optional(),
  durationSec: z.number().nonnegative().nullable().optional(),
  /**
   * Where the whole album cover is, on the Cover Art Archive, to go into the
   * file in place of the video's thumbnail. Sent only after a lookup found the
   * cover, and left out again when an app from before it was known refuses it.
   */
  coverUrl: z.string().min(1).max(2000).optional(),
});
export type EnqueueItem = z.infer<typeof enqueueItemSchema>;

/**
 * A recording MusicBrainz holds that may be the track, on the release that
 * says most about it: the one to take the album, its artists, the year and
 * the track number from. Artists are `;` between them, as every artist field.
 */
export const trackMatchSchema = z.object({
  recordingId: z.string().min(1).max(64),
  title: z.string().max(500),
  artists: z.string().max(500),
  /** What MusicBrainz adds to tell the recording from another of the same title; null when it says nothing. */
  disambiguation: z.string().max(500).nullable(),
  /** The release the track is on. */
  album: z.string().max(500),
  year: z.number().int().min(0).max(9999).nullable(),
  trackNumber: z.number().int().nonnegative().max(9999).nullable(),
  /** How many tracks the disc with this one on it has. */
  trackCount: z.number().int().nonnegative().nullable(),
  releaseType: z.enum(['album', 'ep', 'single', 'other']),
  /** Where the release came out, as its ISO code; `XW` is the whole world. */
  country: z.string().max(8).nullable(),
  /** Of the release the match is on; names its cover on the Cover Art Archive. */
  releaseId: z.string().min(1).max(64),
  releaseGroupId: z.string().min(1).max(64),
  /** How long the recording is. */
  lengthSec: z.number().nonnegative().nullable(),
  /** How well MusicBrainz finds that the recording fits the search, 0 to 100. */
  score: z.number().int().min(0).max(100),
});
export type TrackMatch = z.infer<typeof trackMatchSchema>;

/** What the album of a match says about itself, for finishing the tags from it. */
export const releaseDetailsSchema = z.object({
  /** The album's artists, `;` between them; empty when the release names none. */
  albumArtists: z.string().max(500),
  /** From the most agreed upon to the least. */
  genres: z.array(z.string().max(200)).max(50),
  /** A small copy of the album's cover as a JPEG `data:` URL, for a form to show; null when there is none. */
  cover: z.string().max(1_000_000).nullable(),
  /** Where the whole cover is, to go into the file; null when there is none. */
  coverUrl: z.string().max(2000).nullable(),
});
export type ReleaseDetails = z.infer<typeof releaseDetailsSchema>;

/** A release MusicBrainz holds that may be the album a list is. */
export const albumMatchSchema = z.object({
  releaseId: z.string().min(1).max(64),
  releaseGroupId: z.string().min(1).max(64),
  title: z.string().max(500),
  /** The artists the release is credited to, `;` between them. */
  artists: z.string().max(500),
  year: z.number().int().min(0).max(9999).nullable(),
  releaseType: z.enum(['album', 'ep', 'single', 'other']),
  /** How many tracks the release has on all its discs; null when MusicBrainz does not say. */
  trackCount: z.number().int().nonnegative().nullable(),
});
export type AlbumMatch = z.infer<typeof albumMatchSchema>;

/** One track of a release, in the order the release has them. */
export const albumTrackSchema = z.object({
  title: z.string().min(1).max(500),
  /** The artists the track is credited to, `;` between them; the release's own where the track names none. */
  artists: z.string().max(500),
  lengthSec: z.number().nonnegative().nullable(),
});
export type AlbumTrack = z.infer<typeof albumTrackSchema>;

/** A release for a list's tags to be filled from: its tracks, and what the album says about itself. */
export const albumReleaseSchema = releaseDetailsSchema.extend({
  title: z.string().max(500),
  year: z.number().int().min(0).max(9999).nullable(),
  tracks: z.array(albumTrackSchema).max(2000),
});
export type AlbumRelease = z.infer<typeof albumReleaseSchema>;

export const errorCodeSchema = z.enum([
  'invalid_request',
  'invalid_url',
  'probe_failed',
  'engine_missing',
  'not_found',
  'unavailable',
  'internal',
]);
export type ErrorCode = z.infer<typeof errorCodeSchema>;

// ---------------------------------------------------------------------------
// Native messaging: extension <-> app
// ---------------------------------------------------------------------------
// Frames are UTF-8 JSON prefixed by a 4-byte little-endian length, exactly as
// browsers speak native messaging. Every request gets one response; the app
// additionally pushes `jobs` events while a connection is open.

export const nativeRequestSchema = z.discriminatedUnion('type', [
  z.object({ id: z.number().int().nonnegative(), type: z.literal('ping') }),
  z.object({ id: z.number().int().nonnegative(), type: z.literal('probe'), url: z.string().min(1).max(4000) }),
  z.object({
    id: z.number().int().nonnegative(),
    type: z.literal('enqueue'),
    items: z.array(enqueueItemSchema).min(1).max(500),
    /**
     * What the tracks are together, when they are a playlist's or an album's:
     * the app queues them as one batch, as the window queues a playlist, so
     * that the queue lists them under one name. Left out for tracks sent one
     * by one. An app from before it refuses the field, and is asked again
     * without it. The app keeps the name as it reads, and makes no batch of
     * one with nothing in it.
     */
    batchTitle: z.string().trim().min(1).max(1000).optional(),
  }),
  z.object({ id: z.number().int().nonnegative(), type: z.literal('jobs'), ids: z.array(z.number().int().positive()).max(500) }),
  /**
   * What became of each of these videos. Answered with jobs: for a video, the
   * one waiting or running for it, if any, and the newest download whose file
   * is still to be found — in the music folder, or where a player has filed
   * it since.
   */
  z.object({
    id: z.number().int().nonnegative(),
    type: z.literal('history'),
    urls: z.array(z.string().min(1).max(4000)).min(1).max(500),
  }),
  z.object({ id: z.number().int().nonnegative(), type: z.literal('cancel'), jobId: z.number().int().positive() }),
  z.object({ id: z.number().int().nonnegative(), type: z.literal('show') }),
  /**
   * Videos of a song, for finding whom it was originally by. Answered with
   * [`OriginalArtistCandidate`](originalArtistCandidateSchema)s: what YouTube
   * finds for the title, each with the artist its title or channel names, the
   * ones named most often first.
   */
  z.object({
    id: z.number().int().nonnegative(),
    type: z.literal('findOriginal'),
    title: z.string().trim().min(1).max(500),
  }),
  /**
   * Tracks MusicBrainz holds that may be this one, the ones that say most
   * about them first. Answered with [`TrackMatch`](trackMatchSchema)es. The
   * video's length, when it is known, tells one recording of a song from
   * another.
   */
  z.object({
    id: z.number().int().nonnegative(),
    type: z.literal('lookup'),
    title: z.string().trim().min(1).max(500),
    artist: z.string().max(500).optional(),
    durationSec: z.number().nonnegative().optional(),
  }),
  /**
   * What the album of a match says about itself, asked for once the match is
   * chosen. Answered with [`ReleaseDetails`](releaseDetailsSchema).
   */
  z.object({
    id: z.number().int().nonnegative(),
    type: z.literal('lookupRelease'),
    releaseId: z.string().min(1).max(64),
    releaseGroupId: z.string().min(1).max(64).optional(),
  }),
  /**
   * The releases MusicBrainz holds that may be the album a list of
   * `trackCount` tracks is, the likeliest first. Answered with
   * [`AlbumMatch`](albumMatchSchema)es.
   */
  z.object({
    id: z.number().int().nonnegative(),
    type: z.literal('lookupAlbum'),
    title: z.string().trim().min(1).max(500),
    trackCount: z.number().int().nonnegative().max(500),
  }),
  /**
   * A release's tracks, and what the album says about itself, asked for once
   * a release is chosen. Answered with [`AlbumRelease`](albumReleaseSchema).
   */
  z.object({
    id: z.number().int().nonnegative(),
    type: z.literal('lookupAlbumRelease'),
    releaseId: z.string().min(1).max(64),
    releaseGroupId: z.string().min(1).max(64).optional(),
  }),
]);
export type NativeRequest = z.infer<typeof nativeRequestSchema>;

export const pongSchema = z.object({
  version: z.string(),
  accent: z.string().regex(/^#[0-9a-f]{6}$/).nullable(),
  dev: z.boolean(),
  /**
   * The sites the app knows, by name. An app from before a site was added
   * says nothing of it here, and would read a link of that site as it reads
   * any other site's; see [`tooOldFor`](sites.tooOldFor).
   */
  sites: z.array(z.string().max(40)).optional(),
});
export type Pong = z.infer<typeof pongSchema>;

export const nativeResponseSchema = z.discriminatedUnion('ok', [
  z.object({ id: z.number().int().nullable(), ok: z.literal(true), data: z.unknown() }),
  z.object({
    id: z.number().int().nullable(),
    ok: z.literal(false),
    error: z.object({ code: errorCodeSchema, message: z.string().max(2000) }),
  }),
]);
export type NativeResponse = z.infer<typeof nativeResponseSchema>;
export type NativeError = Extract<NativeResponse, { ok: false }>['error'];

export const nativeEventSchema = z.object({
  event: z.literal('jobs'),
  data: z.array(jobSchema).max(500),
});
export type NativeEvent = z.infer<typeof nativeEventSchema>;
export * from './album';
export * from './artists';
export * from './batch';
export * from './cover';
export * from './format';
export * from './lookup';
export * from './musicbrainz';
export * from './playlist';
export * from './sites';
