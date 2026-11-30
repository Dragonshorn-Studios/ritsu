/**
 * What the popup shows for a page, and the order it is decided in. Kept apart
 * from the window itself so the rules can be tested without one.
 */
import {
  isActive,
  isAlbumPlaylist,
  type EnqueueItem,
  type Job,
  type PlaylistEntry,
  type PlaylistInfo,
  type ProbeResult,
  type TrackMeta,
} from '@ritsu/protocol';

import { pageKey } from '../shared/youtube';

export type TrackProbe = Extract<ProbeResult, { kind: 'track' }>;
export type PlaylistProbe = Extract<ProbeResult, { kind: 'playlist' }>;

export type Paste = { kind: 'paste' };
export type Saved = { kind: 'saved'; job: Job };
export type Loading = { kind: 'loading'; message: string };
export type Form = {
  kind: 'form';
  probe: TrackProbe;
  track: TrackMeta;
  single: boolean;
  /**
   * The form came from what the app said last time, and the app has not said
   * yet whether this video is already waiting or in the library; the
   * Download button waits for that.
   */
  checking: boolean;
  /** Where "Back" leads: to the paste box, or to the page the form was opened from. */
  back: Paste | Saved;
};
export type Playlist = { kind: 'playlist'; probe: PlaylistProbe; known: Job[] };
export type Working = { kind: 'working'; jobs: Job[] };

/** What the popup shows for a page. */
export type PageState = Loading | Paste | Form | Playlist | Working | Saved;

/** The longest album the app accepts, as for a title. */
const MAX_ALBUM = 500;
const SINGLE = ' (Single)';

/**
 * The album a single is filed under. A title right at the cap leaves no
 * room for the addition, so the title gives way: the app would refuse the
 * lot otherwise.
 */
export function singleAlbum(title: string): string {
  const name = title.trim();
  if (name.length + SINGLE.length <= MAX_ALBUM) {
    return name + SINGLE;
  }
  const room = MAX_ALBUM - SINGLE.length;
  // Not through the middle of a character that takes two units.
  const cut = /[\uD800-\uDBFF]/.test(name.charAt(room - 1)) ? room - 1 : room;
  return name.slice(0, cut).trimEnd() + SINGLE;
}

/** The tags that will be downloaded. For a single, the album follows the title. */
export function tagsOf(track: TrackMeta, single: boolean): TrackMeta {
  return single ? { ...track, album: singleAlbum(track.title) } : track;
}

/** What downloading a whole playlist asks for; each entry is tagged from its own metadata. */
export function playlistItems(playlist: PlaylistInfo): EnqueueItem[] {
  return playlist.entries.map((entry) => ({
    url: entry.url,
    track: null,
    title: entry.title,
    durationSec: entry.durationSec,
  }));
}

/** How a video offers the playlist its link named beside it. */
export type Beside = {
  album: boolean;
  /** The text of the button that downloads the whole playlist. */
  whole: string;
  /** The text of the button that downloads the video alone. */
  video: string;
  /** Which of the two is the main button. */
  primary: 'playlist' | 'video';
};

/**
 * The choice a link to a video inside a playlist gives: the video, or the
 * whole playlist. For an album, which is what such a link usually shares,
 * the whole is the main button and the one video the other way round. For
 * any other list, such as the "up next" mix YouTube adds to links by
 * itself, the video stays the main button. Nothing for a video alone.
 */
export function beside(playlist: PlaylistInfo | null | undefined): Beside | null {
  if (!playlist) {
    return null;
  }
  const album = isAlbumPlaylist(playlist);
  const count = playlist.entries.length;
  return {
    album,
    whole: album ? `Download album (${count})` : `Download playlist (${count})`,
    video: album ? 'Just this video' : 'Download MP3',
    primary: album ? 'playlist' : 'video',
  };
}

export type SettledView = Working | Saved;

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

/** Downloading the same thing again. */
export function againOf(job: Job): EnqueueItem[] {
  return [
    {
      url: job.url,
      track: job.track,
      title: job.title,
      thumbnail: job.thumbnail,
      durationSec: job.durationSec,
    },
  ];
}

/** The form for a video that is in the library, starting from the tags it was saved with. */
export function editOf(job: Job): Form {
  return {
    kind: 'form',
    probe: videoOf(job),
    track: job.track,
    single: false,
    checking: false,
    back: { kind: 'saved', job },
  };
}

/** What the popup may ask. */
export interface PageSource {
  /** What the app said when this page was last looked up, when that is recent enough. */
  kept(link: string): Promise<ProbeResult | null>;
  /** What the app already has for these links; nothing when it cannot say. */
  history(urls: string[]): Promise<Job[]>;
  /** Asks the app what a link is. */
  probe(link: string): Promise<ProbeResult>;
}

/** One thing to show, in the order it is decided. */
export type PageStep =
  /** The kept answer: shown at once, while the app is asked about the video. */
  | { step: 'kept'; probe: ProbeResult }
  /** A page never seen before: the lookup takes a moment. */
  | { step: 'looking' }
  /** The video is downloading right now, or is in the library already. */
  | { step: 'settled'; view: SettledView }
  | { step: 'form'; probe: TrackProbe }
  | { step: 'playlist'; probe: PlaylistProbe; known: Job[] };

/**
 * What to show for a link, step by step. What the app already knows about it
 * comes first, then what it said last time; only a page never seen before is
 * looked up afresh. `again` skips what was said last time.
 */
export async function* openPage(
  link: string,
  source: PageSource,
  { again = false }: { again?: boolean } = {},
): AsyncGenerator<PageStep> {
  const kept = again ? null : await source.kept(link);
  if (kept) {
    yield { step: 'kept', probe: kept };
  } else {
    yield { step: 'looking' };
  }

  // A video being downloaded right now, or already in the library, is shown
  // as that; its tags need no lookup.
  const view = settledView(await source.history([link]));
  if (view) {
    yield { step: 'settled', view };
    return;
  }
  const probe = kept ?? (await source.probe(link));
  if (probe.kind === 'track') {
    yield { step: 'form', probe };
    return;
  }
  yield {
    step: 'playlist',
    probe,
    known: await source.history(probe.entries.map((entry) => entry.url)),
  };
}

/** The state to show after a step. What the user typed into a form that stays is kept. */
export function after(step: PageStep, current: PageState): PageState {
  switch (step.step) {
    case 'looking':
      return { kind: 'loading', message: 'Looking up the video…' };
    case 'settled':
      return step.view;
    case 'kept':
      return step.probe.kind === 'track'
        ? {
            kind: 'form',
            probe: step.probe,
            track: step.probe.track,
            single: false,
            checking: true,
            back: { kind: 'paste' },
          }
        : { kind: 'playlist', probe: step.probe, known: [] };
    case 'form':
      return current.kind === 'form' && current.probe.url === step.probe.url
        ? { ...current, checking: false }
        : {
            kind: 'form',
            probe: step.probe,
            track: step.probe.track,
            single: false,
            checking: false,
            back: { kind: 'paste' },
          };
    case 'playlist':
      return current.kind === 'playlist' && current.probe.url === step.probe.url
        ? { ...current, known: step.known }
        : { kind: 'playlist', probe: step.probe, known: step.known };
    default:
      return current;
  }
}
