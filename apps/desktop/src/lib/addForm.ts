import type { EnqueueItem, ProbeResult, ReleaseDetails, TrackMatch, TrackMeta } from '@ritsu/protocol';
import { applied, coverAsked, type CoverMark } from '@ritsu/protocol';

/** A video to check before it is downloaded. */
export type TrackProbe = Extract<ProbeResult, { kind: 'track' }>;

/** An album cover as a lookup's answer gives it: what the form shows, and where the file gets the whole one. */
export type AlbumCover = { preview: string; url: string };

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
