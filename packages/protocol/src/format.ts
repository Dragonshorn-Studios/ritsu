/**
 * Small text formatters shared by the desktop app and the extension.
 */
import type { Job, JobStatus, PlaylistInfo } from './index';

/** `true` while a job is queued or being worked on. */
export function isActive(status: JobStatus): boolean {
  return status === 'queued' || status === 'probing' || status === 'downloading' || status === 'tagging';
}

/**
 * `true` for the playlists YouTube files as albums. A link to a video with
 * such a list is how an album is shared, so there the whole is the main
 * choice and the one video the other way round; for any other list, such as
 * the "up next" mix YouTube adds to links by itself, the video stays the
 * main choice.
 */
export function isAlbumPlaylist(playlist: PlaylistInfo | null | undefined): boolean {
  return /[?&]list=OLAK5uy_/.test(playlist?.url ?? '');
}

/**
 * How many videos a playlist has, and which of them are on offer. A long
 * one is cut at what the app reads, and only those get downloaded.
 */
export function playlistSummary(playlist: PlaylistInfo): string {
  const count = playlist.truncated
    ? `${playlist.count} videos; only the first ${playlist.entries.length} are on offer`
    : `${playlist.count} videos`;
  return `${count}, ready to check before anything is downloaded.`;
}

/** How a video offers the playlist its link named beside it. */
export type PlaylistChoice = {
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
export function playlistChoice(playlist: PlaylistInfo | null | undefined): PlaylistChoice | null {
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

export function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[unit]}`;
}

export function formatSpeed(bytesPerSecond: number | null): string {
  return bytesPerSecond === null ? '' : `${formatBytes(bytesPerSecond)}/s`;
}

/** `m:ss`, or `h:mm:ss` for long files. */
export function formatDuration(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) {
    return '';
  }
  const total = Math.max(0, Math.round(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${m}:${ss}`;
}

export function formatEta(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) {
    return '';
  }
  const total = Math.round(seconds);
  if (total < 3) {
    return 'almost done';
  }
  if (total < 60) {
    return `${total}s left`;
  }
  const minutes = Math.floor(total / 60);
  return minutes < 60 ? `${minutes} min left` : `${Math.floor(minutes / 60)} h ${minutes % 60} min left`;
}

/** One line saying what a job is doing right now. */
export function describeJob(job: Job): string {
  switch (job.status) {
    case 'queued':
      return 'Waiting in the queue';
    case 'probing':
      return 'Looking up the video';
    case 'downloading':
      // yt-dlp takes a few seconds to get going; a bar stuck at zero looks
      // like nothing is happening.
      if (job.progress <= 0 && job.speedBps === null) {
        return 'Starting download…';
      }
      return [`${Math.round(job.progress * 100)}%`, formatSpeed(job.speedBps), formatEta(job.etaSec)]
        .filter(Boolean)
        .join('  ·  ');
    case 'tagging':
      return 'Adding tags and cover art';
    case 'done':
      // A file that was looked for and found elsewhere, or not at all, says
      // so; any other still names where it was filed.
      if (job.fileLocation === 'missing') {
        return 'The file is not in the music folder any more';
      }
      return job.fileLocation === 'moved'
        ? `In your library at ${tailOf(job.movedTo)}`
        : (job.filePath ?? 'Finished');
    case 'failed':
      return job.error ?? 'Failed';
    case 'cancelled':
      return 'Cancelled';
    default:
      return '';
  }
}

/**
 * The end of a path a player named — its file, and the folder it is in —
 * which is what tells one moved file from another where a whole path would
 * not fit. The path itself when it has no folders.
 */
export function tailOf(path: string | null | undefined): string {
  if (!path) {
    return '';
  }
  const parts = path.split(/[\\/]/).filter(Boolean);
  if (parts.length < 2) {
    return path;
  }
  const separator = path.includes('\\') ? '\\' : '/';
  return parts.slice(-2).join(separator);
}

/** "Artist – Title", the way the interface names a track. */
export function trackLabel(artist: string, title: string): string {
  return title && artist && artist !== title ? `${artist} – ${title}` : title || artist;
}
