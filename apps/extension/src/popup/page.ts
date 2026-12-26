/**
 * What the popup shows for a page, and the order it is decided in. Kept apart
 * from the window itself so the rules can be tested without one.
 */
import {
  applyAlbum,
  applied,
  availableEntries,
  batchFor,
  coverAsked,
  coverFrom,
  isAlbumPlaylist,
  isActive,
  offeredEntries,
  siteOf,
  soundcloudAddress,
  withBatch,
  withoutAlbumCover,
  type AlbumCover,
  type AlbumRelease,
  type BatchTags,
  type CoverMark,
  type EnqueueItem,
  type Job,
  type PlacedCount,
  type PlaylistEntry,
  type PlaylistInfo,
  type ProbeResult,
  type ReleaseDetails,
  type TrackMatch,
  type TrackMeta,
} from '@ritsu/protocol';

import { classifyLink, isShortLink, pageKey } from '../shared/links';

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
  /** What the video is said to be a cover of: what the app worked out from the titles, until it is changed. */
  cover: CoverMark;
  /**
   * The album cover a lookup found: shown in place of the video's thumbnail,
   * and put into the file. Null until a match that has one is chosen, or a
   * release that filled the album's review, and once the thumbnail is gone
   * back to.
   */
  albumCover?: AlbumCover | null;
  /**
   * The form came from what the app said last time, and the app has not said
   * yet whether this video is already waiting or in the library; the
   * Download button waits for that.
   */
  checking: boolean;
  /** Where "Back" leads: to the paste box, or to the page the form was opened from. */
  back: Paste | Saved | Playlist;
};
/** A playlist to review before it is downloaded. */
export type Playlist = {
  kind: 'playlist';
  probe: PlaylistProbe;
  /** The downloads the app already has for the entries. */
  known: Job[];
  /** What every track is given on top of its own title and artist. */
  batch: BatchTags;
  /** The video the link named besides the playlist, when it is offered on its own. */
  video?: TrackProbe;
  /**
   * The release that filled the review from MusicBrainz, once one has: its
   * cover as the review shows it, null when it has none and once the
   * thumbnails are gone back to, whether unmatched tracks are left out of the
   * download, and how many of the list's tracks it placed. While it is there,
   * the one video of the link is opened as the review has it.
   */
  release?: { cover: AlbumCover | null; matchedOnly: boolean; placed: PlacedCount };
};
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

/** A SoundCloud track as the app keeps it: by the one spelling of its address, whatever else its link says. */
function soundcloudKey(url: string): string {
  return `link:${soundcloudAddress(url) ?? url}`;
}

/** Of a playlist's entries, the ones the app has a download for, by entry address. */
export function downloadsOf(entries: PlaylistEntry[], history: Job[]): Map<string, Job> {
  const byVideo = new Map<string, Job>();
  for (const job of history) {
    // A YouTube video by its id, however its link was spelled.
    const key = siteOf(job.url) === 'soundcloud' ? soundcloudKey(job.url) : job.videoId ? `video:${job.videoId}` : `link:${job.url}`;
    // A download still running says more than an earlier finished one.
    if (!byVideo.has(key) || isActive(job.status)) {
      byVideo.set(key, job);
    }
  }
  const downloads = new Map<string, Job>();
  for (const entry of entries) {
    const job = byVideo.get(siteOf(entry.url) === 'soundcloud' ? soundcloudKey(entry.url) : pageKey(entry.url));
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
    cover: job.cover,
    durationSec: job.durationSec,
    thumbnail: job.thumbnail,
    channel: null,
  };
}

/** Downloading the same thing again, with the cover it was marked as. */
export function againOf(job: Job): EnqueueItem[] {
  const item: EnqueueItem = {
    url: job.url,
    track: job.track,
    title: job.title,
    thumbnail: job.thumbnail,
    durationSec: job.durationSec,
  };
  if (job.cover) {
    item.cover = { isCover: true, originalArtist: job.cover.originalArtist ?? '' };
  }
  return [item];
}

/** The form for a video that is in the library, starting from the tags it was saved with. */
export function editOf(job: Job): Form {
  return {
    kind: 'form',
    probe: videoOf(job),
    track: job.track,
    single: false,
    cover: coverFrom(job.cover),
    checking: false,
    back: { kind: 'saved', job },
  };
}

/** The form once a match was chosen for its track: filled from the match and its album, cover and all. */
export function withMatch(form: Form, match: TrackMatch, details: ReleaseDetails): Form {
  return {
    ...form,
    track: applied(form.track, match, details),
    // The album is the match's now, and is no longer made from the title.
    single: false,
    albumCover: details.cover && details.coverUrl ? { preview: details.cover, url: details.coverUrl } : null,
  };
}

/** What the form asks the app to download. */
export function formItems(form: Form): EnqueueItem[] {
  // What the controls say about the cover once the titles said anything;
  // left to the titles when neither does.
  const cover = coverAsked(form.cover, form.probe.cover);
  return [
    {
      url: form.probe.url,
      track: tagsOf(form.track, form.single),
      ...(cover ? { cover } : {}),
      title: form.probe.title,
      thumbnail: form.probe.thumbnail,
      durationSec: form.probe.durationSec,
      // The album cover a lookup found goes into the file in place of the thumbnail.
      ...(form.albumCover ? { coverUrl: form.albumCover.url } : {}),
    },
  ];
}

/**
 * A review once a release was chosen for its album: filled from the release,
 * cover and all, and saying how many of its available entries the release
 * holds. One that holds none of them leaves the review as it is: it is not the
 * album.
 */
export function withAlbum(
  review: Playlist,
  release: AlbumRelease,
): { review: Playlist; placed: number; of: number } {
  const applied = applyAlbum(review.probe.entries, review.batch, release);
  if (applied.placed === 0) {
    return { review, placed: 0, of: offeredEntries(review.probe.entries).length };
  }
  const of = offeredEntries(applied.entries).length;
  return {
    review: {
      ...review,
      probe: { ...review.probe, entries: applied.entries },
      batch: applied.batch,
      release: { cover: applied.cover, matchedOnly: review.release?.matchedOnly ?? false, placed: { on: applied.placed, of } },
    },
    placed: applied.placed,
    of,
  };
}

/** A review with the cover of the album looked up taken off again: each file gets its video's thumbnail, and nothing else changes. The release's tags, placement counts and whether unmatched tracks are skipped stay. */
export function thumbnailsAgain(review: Playlist): Playlist {
  return {
    ...review,
    release: review.release ? { ...review.release, cover: null } : review.release,
    probe: { ...review.probe, entries: withoutAlbumCover(review.probe.entries) },
  };
}

/** A review with skipping of unmatched tracks turned on or off. Does nothing before a release has filled the review. */
export function withMatchedOnly(review: Playlist, matchedOnly: boolean): Playlist {
  return review.release ? { ...review, release: { ...review.release, matchedOnly } } : review;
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

/** What the app already has for the tracks of a playlist that can be had; nothing is asked of it for none of them. */
export async function historyOf(source: PageSource, playlist: PlaylistInfo): Promise<Job[]> {
  const addresses = availableEntries(playlist).map((entry) => entry.url);
  return addresses.length > 0 ? source.history(addresses) : [];
}

/** One thing to show, in the order it is decided. */
export type PageStep =
  /** The kept answer: shown at once, while the app is asked about the page. */
  | { step: 'kept'; probe: ProbeResult }
  /** A page never seen before: the lookup takes a moment. */
  | { step: 'looking' }
  /** The track is downloading right now, or is in the library already. */
  | { step: 'settled'; view: SettledView }
  | { step: 'form'; probe: TrackProbe }
  /** The playlist to review; `video` is the one the link named besides it. */
  | { step: 'playlist'; probe: PlaylistProbe; known: Job[]; video?: TrackProbe };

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

  // A track being downloaded right now, or already in the library, is shown
  // as that; its tags need no lookup. So is one whose link leads to it by
  // another way, as a SoundCloud short link does: the app cannot have known
  // which track it was until it looked, so it is asked again by the track's
  // own address.
  const view = settledView(await source.history([link]));
  if (view) {
    yield { step: 'settled', view };
    return;
  }
  const probe = kept ?? (await source.probe(link));
  // Only a SoundCloud short link leaves the app unable to know which track
  // it was asked about.
  const own =
    probe.kind === 'track' && siteOf(link) === 'soundcloud' && soundcloudAddress(link) !== probe.url ? probe.url : null;
  if (own) {
    const settled = settledView(await source.history([own]));
    if (settled) {
      yield { step: 'settled', view: settled };
      return;
    }
  }
  // A link to a track inside an album opens on the album, which is what the
  // link shares; the track stays a click away.
  const beside = probe.kind === 'track' ? (probe.playlist ?? null) : null;
  if (probe.kind === 'track' && beside && isAlbumPlaylist(beside)) {
    yield { step: 'playlist', probe: { ...beside, kind: 'playlist' }, known: await historyOf(source, beside), video: probe };
    return;
  }
  if (probe.kind === 'track') {
    yield { step: 'form', probe };
    return;
  }
  yield { step: 'playlist', probe, known: await historyOf(source, probe) };
}

/** A playlist to review, its tags starting out as suggested. */
export function reviewOf(probe: PlaylistInfo, known: Job[], video?: TrackProbe): Playlist {
  // A playlist beside a video comes without the kind a playlist page has.
  const full: PlaylistProbe = { ...probe, kind: 'playlist' };
  return { kind: 'playlist', probe: full, known, batch: batchFor(full), ...(video ? { video } : {}) };
}

/**
 * The form for the one video of a link that named an album too; Back returns
 * to the album. Once a release filled the album's review, the video is opened
 * as the review has it, the release's tags and its cover where the video took
 * it; until then it is opened on its own, as the app described it.
 */
export function justVideo(review: Playlist): Form | null {
  const video = review.video;
  if (!video) {
    return null;
  }
  const matchedOnly = review.release?.matchedOnly === true;
  const row = review.release
    ? withBatch(review.probe.entries, review.batch, { matchedOnly })[
        review.probe.entries.findIndex((entry) => entry.url === video.url)
      ]
    : undefined;
  return {
    kind: 'form',
    probe: video,
    track: row?.track ?? video.track,
    single: false,
    cover: coverFrom(video.cover),
    // The release's cover goes with the track where it took it, and only while the review shows it.
    ...(row?.coverUrl && review.release?.cover ? { albumCover: review.release.cover } : {}),
    checking: false,
    back: review,
  };
}

/** What a playlist is downloaded with once its tags were checked. A track that cannot be had, or is skipped as unmatched, is left out. */
export function reviewItems(review: Playlist): EnqueueItem[] {
  const matchedOnly = review.release?.matchedOnly === true;
  return offeredEntries(withBatch(review.probe.entries, review.batch, { matchedOnly }), { matchedOnly }).map((entry) => ({
    url: entry.url,
    track: entry.track,
    title: entry.title,
    durationSec: entry.durationSec,
    // Where the listing knew the track's artwork, so that its file gets it.
    ...(entry.thumbnail ? { thumbnail: entry.thumbnail } : {}),
    // The cover of the album a lookup found, in place of the video's thumbnail.
    ...(entry.coverUrl ? { coverUrl: entry.coverUrl } : {}),
  }));
}

/**
 * What is sent to the app for a download, or for several that are one
 * list's tracks: the downloads, and the name they go under when they are.
 */
export type Download = { items: EnqueueItem[]; batchTitle?: string };

/**
 * What a review of a list downloads: its tracks that can be had, less any
 * skipped as unmatched, sent under the list's own name, so that the app queues
 * them as one batch and its window lists them together.
 */
export function reviewDownload(review: Playlist): Download {
  return { items: reviewItems(review), batchTitle: review.probe.title };
}

/**
 * What the browser's menu sends the app for a link, which is one click and
 * asks nothing: the link itself for a track, which the app then looks up, as
 * for a track sent without tags; or, for a playlist or a set, the tracks
 * that can be had, tagged as a review would suggest them, under the list's
 * name. A short link may lead to either, so it is looked up first: a set as
 * its tracks, and a track by its own address, as the app would know it. A
 * list is never sent as one link, as one job is one track.
 */
export async function menuDownload(source: Pick<PageSource, 'probe'>, link: string): Promise<Download> {
  if (classifyLink(link) !== 'playlist' && !isShortLink(link)) {
    return { items: [{ url: link, track: null }] };
  }
  const probe = await source.probe(link);
  return probe.kind === 'playlist'
    ? reviewDownload(reviewOf(probe, []))
    : { items: [{ url: probe.url, track: null }] };
}

/** The state to show after a step. What the user typed into a form that stays is kept. */
export function after(step: PageStep, current: PageState): PageState {
  switch (step.step) {
    case 'looking':
      return { kind: 'loading', message: 'Looking up the link…' };
    case 'settled':
      return step.view;
    case 'kept': {
      const { probe } = step;
      if (probe.kind === 'playlist') {
        return reviewOf(probe, []);
      }
      // An album beside the video is reviewed first; the video stays a click away.
      const beside = probe.playlist;
      return beside && isAlbumPlaylist(beside)
        ? reviewOf(beside, [], probe)
        : {
            kind: 'form',
            probe,
            track: probe.track,
            single: false,
            cover: coverFrom(probe.cover),
            checking: true,
            back: { kind: 'paste' },
          };
    }
    case 'form':
      return current.kind === 'form' && current.probe.url === step.probe.url
        ? { ...current, checking: false }
        : {
            kind: 'form',
            probe: step.probe,
            track: step.probe.track,
            single: false,
            cover: coverFrom(step.probe.cover),
            checking: false,
            back: { kind: 'paste' },
          };
    case 'playlist':
      // The playlist may have been on screen from what was kept: its tags are kept then.
      return current.kind === 'playlist' && current.probe.url === step.probe.url
        ? { ...current, known: step.known }
        : reviewOf(step.probe, step.known, step.video);
    default:
      return current;
  }
}
