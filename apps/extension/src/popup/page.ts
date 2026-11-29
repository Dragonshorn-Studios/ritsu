/**
 * What the popup shows for a page, decided from what the app already knows.
 * Kept apart from the window itself so the rules can be tested without one.
 */
import {
  isActive,
  type Job,
  type PlaylistEntry,
  type ProbeResult,
  type TrackMeta,
} from '@ritsu/protocol';

import { pageKey } from '../shared/youtube';

type TrackProbe = Extract<ProbeResult, { kind: 'track' }>;

/** The album a single is filed under. */
export function singleAlbum(title: string): string {
  return `${title.trim()} (Single)`;
}

/** The tags that will be downloaded. For a single, the album follows the title. */
export function tagsOf(track: TrackMeta, single: boolean): TrackMeta {
  return single ? { ...track, album: singleAlbum(track.title) } : track;
}

export type SettledView = { kind: 'working'; jobs: Job[] } | { kind: 'saved'; job: Job };

/**
 * What the app's history for a video says to show in place of the download
 * form: it is being downloaded right now, or it is in the library already.
 */
export function settledView(history: Job[]): SettledView | null {
  const active = history.filter((job) => isActive(job.status));
  if (active.length > 0) {
    return { kind: 'working', jobs: active };
  }
  const saved = history.find((job) => job.status === 'done');
  return saved ? { kind: 'saved', job: saved } : null;
}

/** Of a playlist's entries, the ones the app has a download for, by entry address. */
export function downloadsOf(entries: PlaylistEntry[], history: Job[]): Map<string, Job> {
  const byVideo = new Map<string, Job>();
  for (const job of history) {
    const key = job.videoId ? `video:${job.videoId}` : `link:${job.url}`;
    // A download still running says more than an earlier finished one.
    if (!byVideo.has(key) || isActive(job.status)) {
      byVideo.set(key, job);
    }
  }
  const downloads = new Map<string, Job>();
  for (const entry of entries) {
    const job = byVideo.get(pageKey(entry.url));
    if (job) {
      downloads.set(entry.url, job);
    }
  }
  return downloads;
}

/** The video a download came from, as the form shows it. */
export function videoOf(job: Job): TrackProbe {
  return {
    kind: 'track',
    url: job.url,
    videoId: job.videoId,
    title: job.title,
    track: job.track,
    durationSec: job.durationSec,
    thumbnail: job.thumbnail,
    channel: null,
  };
}
