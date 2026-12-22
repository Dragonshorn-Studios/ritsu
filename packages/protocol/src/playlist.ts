/**
 * Reviewing a playlist before it is downloaded: what the whole batch
 * shares, where the suggestions come from, and the tags each track ends up
 * with. Shared by the app's dialog and the extension's popup.
 */
import { hasArtists } from './artists';
import { isAlbumPlaylist } from './format';
import type { PlaylistEntry, PlaylistInfo, TrackMeta } from './index';

/** The tags a track starts with when the app said nothing about it. */
export const UNTAGGED_TRACK: TrackMeta = {
  title: '',
  artist: '',
  album: '',
  albumArtist: '',
  trackNumber: null,
  year: null,
  genre: '',
};

/** A track's tags, when the app said something about it. */
export function entryTrack(entry: PlaylistEntry): TrackMeta {
  if (entry.track) {
    return entry.track;
  }
  // An app from before entries carried tags: what its title says, the
  // channel as the artist — editable in the review like any other row.
  return {
    title: entry.title,
    artist: entry.channel ? channelArtist(entry.channel) || 'Unknown Artist' : 'Unknown Artist',
    album: '',
    albumArtist: '',
    trackNumber: null,
    year: null,
    genre: '',
  };
}

/** An entry whose tags are set, ready to be checked and sent back. */
export function normalizeEntry(entry: PlaylistEntry): PlaylistEntry {
  return { ...entry, track: entryTrack(entry) };
}

/** The channel's name as an artist's name. */
export function channelArtist(channel: string): string {
  const trimmed = channel.trim();
  const withoutTopic = trimmed.endsWith(' - Topic') ? trimmed.slice(0, -' - Topic'.length) : trimmed;
  return withoutTopic.replace(/\s+/g, ' ').trim();
}

/** What every track of a batch is given on top of its own title and artist. */
export interface BatchTags {
  album: string;
  albumArtist: string;
  year: number | null;
  genre: string;
  /** Number the tracks 1 onward, in the order they are shown in. */
  numbered: boolean;
}

/**
 * The artist an album is by, going by who uploaded its videos: the channel
 * behind more than half of them. Nothing when there is no such one, as on a
 * compilation.
 */
export function suggestedAlbumArtist(entries: readonly PlaylistEntry[]): string {
  const uploads = new Map<string, number>();
  for (const entry of entries) {
    const channel = channelArtist(entry.channel ?? '');
    if (channel) {
      uploads.set(channel, (uploads.get(channel) ?? 0) + 1);
    }
  }
  const [artist, count] = [...uploads].sort(([, a], [, b]) => b - a)[0] ?? ['', 0];
  return artist && count > entries.length / 2 ? artist : '';
}

/** What the batch starts out with: the playlist's title as the album when it is one, and who uploaded the videos as its artist. */
export function batchFor(playlist: PlaylistInfo): BatchTags {
  return {
    album: isAlbumPlaylist(playlist) ? playlist.title : '',
    albumArtist: suggestedAlbumArtist(playlist.entries),
    year: null,
    genre: '',
    numbered: true,
  };
}

/** An entry whose tags are set: what a review shows and sends. */
export interface ReviewEntry extends PlaylistEntry {
  track: TrackMeta;
}

/** The tracks as they are downloaded: their own title and artist, and what the batch shares. */
export function withBatch(entries: readonly PlaylistEntry[], batch: BatchTags): ReviewEntry[] {
  return entries.map((entry, index): ReviewEntry => ({
    ...entry,
    track: {
      ...entryTrack(entry),
      album: batch.album.trim(),
      albumArtist: batch.albumArtist.trim(),
      year: batch.year,
      genre: batch.genre.trim(),
      trackNumber: batch.numbered ? index + 1 : null,
    },
  }));
}

/** The first track whose title or artist is missing, if any: a track needs both. */
export function incompleteTrack(entries: readonly PlaylistEntry[]): PlaylistEntry | null {
  return entries.find((entry) => !entryTrack(entry).title.trim() || !hasArtists(entryTrack(entry).artist)) ?? null;
}

/** A track number or a year from what was typed, or `null` for nothing or nonsense. No more than four digits. */
export function countOf(text: string): number | null {
  const digits = text.trim();
  if (!/^\d+$/.test(digits)) {
    return null;
  }
  return Math.min(9999, Number(digits));
}
