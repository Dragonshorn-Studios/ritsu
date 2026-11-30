/**
 * Reviewing a playlist before it is downloaded: what the whole batch
 * shares, where the suggestions come from, and the tags each track ends up
 * with. Shared by the app's dialog and the extension's popup.
 */
import { isAlbumPlaylist } from './format';
import type { PlaylistEntry, PlaylistInfo } from './index';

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
 * compilation. YouTube's own channels for artists are named "Artist - Topic".
 */
export function suggestedAlbumArtist(entries: readonly PlaylistEntry[]): string {
  const uploads = new Map<string, number>();
  for (const entry of entries) {
    const channel = entry.channel?.replace(/\s+-\s+Topic$/, '').trim();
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

/** The tracks as they are downloaded: their own title and artist, and what the batch shares. */
export function withBatch(entries: readonly PlaylistEntry[], batch: BatchTags): PlaylistEntry[] {
  return entries.map((entry, index) => ({
    ...entry,
    track: {
      ...entry.track,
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
  return entries.find((entry) => !entry.track.title.trim() || !entry.track.artist.trim()) ?? null;
}

/** A track number or a year from what was typed, or `null` for nothing or nonsense. No more than four digits. */
export function countOf(text: string): number | null {
  const digits = text.trim();
  if (!/^\d+$/.test(digits)) {
    return null;
  }
  return Math.min(9999, Number(digits));
}
