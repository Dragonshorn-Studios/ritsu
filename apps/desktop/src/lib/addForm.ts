import type {
  AlbumCover,
  AlbumRelease,
  BatchTags,
  EnqueueItem,
  PlacedCount,
  PlaylistEntry,
  ProbeResult,
  ReleaseDetails,
  TrackMatch,
  TrackMeta,
} from '@ritsu/protocol';
import {
  applied,
  applyAlbum,
  coverAsked,
  offeredEntries,
  withBatch,
  withoutAlbumCover,
  type CoverMark,
} from '@ritsu/protocol';

/** A video to check before it is downloaded. */
export type TrackProbe = Extract<ProbeResult, { kind: 'track' }>;

export type { AlbumCover, PlacedCount };

/**
 * The release a lookup of the album filled a review with: its cover (null
 * while thumbnails are used), whether unmatched tracks are skipped, and how
 * many of the list's tracks it placed.
 */
export interface ReviewRelease {
  cover: AlbumCover | null;
  matchedOnly: boolean;
  placed: PlacedCount;
}

/**
 * Applies a chosen MusicBrainz release to a playlist review. A release that
 * holds none of the tracks leaves the review as it stands; otherwise it
 * replaces the tracks, batch tags and cover, keeping whether unmatched tracks
 * were being skipped.
 */
export function applyReviewAlbum(
  tracks: readonly PlaylistEntry[],
  batch: BatchTags,
  release: ReviewRelease | null,
  chosen: AlbumRelease,
): { tracks: PlaylistEntry[]; batch: BatchTags; release: ReviewRelease | null; placed: number } {
  const applied = applyAlbum(tracks, batch, chosen);
  if (applied.placed === 0) {
    return { tracks: [...tracks], batch, release, placed: 0 };
  }
  const of = offeredEntries(applied.entries).length;
  return {
    tracks: applied.entries,
    batch: applied.batch,
    release: { cover: applied.cover, matchedOnly: release?.matchedOnly ?? false, placed: { on: applied.placed, of } },
    placed: applied.placed,
  };
}

/** Takes the release's album cover off every track, keeping tags, placement counts and whether unmatched tracks are skipped. */
export function reviewThumbnailsAgain(
  tracks: readonly PlaylistEntry[],
  release: ReviewRelease | null,
): { tracks: PlaylistEntry[]; release: ReviewRelease | null } {
  return {
    tracks: withoutAlbumCover(tracks),
    release: release ? { ...release, cover: null } : null,
  };
}

/** Turns skipping of unmatched tracks on or off. Does nothing before a release has filled the review. */
export function reviewMatchedOnly(release: ReviewRelease | null, matchedOnly: boolean): ReviewRelease | null {
  return release ? { ...release, matchedOnly } : null;
}

/**
 * The tags and album cover for opening the one video of a link that named an
 * album too, once a release filled the review; null before any release was
 * chosen, or when the list does not hold the video, so the video opens as the
 * app described it.
 */
export function justThisVideoForm(
  video: TrackProbe,
  tracks: readonly PlaylistEntry[],
  batch: BatchTags,
  release: ReviewRelease | null,
): { meta: TrackMeta; albumCover: AlbumCover | null } | null {
  if (!release) {
    return null;
  }
  const row = withBatch(tracks, batch, { matchedOnly: release.matchedOnly }).find((entry) => entry.url === video.url);
  if (!row) {
    return null;
  }
  return {
    meta: row.track,
    albumCover: row.coverUrl && release.cover ? release.cover : null,
  };
}

/** The cover of an album as a lookup's answer gives it, or null when it has none. */
export const albumCoverOf = (details: ReleaseDetails): AlbumCover | null =>
  details.cover && details.coverUrl ? { preview: details.cover, url: details.coverUrl } : null;

/**
 * The tags once a match was chosen: the match's and its album's, over what
 * the form holds. The form's own title stays where it is not the match's, as
 * whoever typed it meant it.
 */
export const withMatch = (meta: TrackMeta, match: TrackMatch, details: ReleaseDetails): TrackMeta =>
  applied(meta, match, details);

/** What the window asks the app to download for one video. */
export function videoItem(
  video: TrackProbe,
  meta: TrackMeta,
  cover: CoverMark,
  albumCover: AlbumCover | null,
): EnqueueItem {
  return {
    url: video.url,
    track: meta,
    // What the controls say about the cover once the titles said anything;
    // left to the titles when neither does.
    cover: coverAsked(cover, video.cover),
    title: video.title,
    thumbnail: video.thumbnail,
    durationSec: video.durationSec,
    // The album cover a lookup found goes into the file in place of the
    // thumbnail; sent only while the form shows it.
    ...(albumCover ? { coverUrl: albumCover.url } : {}),
  };
}
