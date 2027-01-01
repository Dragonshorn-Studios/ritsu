/** Typed calls into the app's Rust half. */

import { invoke } from '@tauri-apps/api/core';
import type {
  AlbumMatch,
  AlbumRelease,
  CoverMark,
  EnqueueItem,
  Job,
  OriginalArtistCandidate,
  PlaylistEntry,
  ProbeResult,
  ReleaseDetails,
  TrackMatch,
  TrackMeta,
} from '@ritsu/protocol';

import type {
  AlbumDetail,
  AlbumEdit,
  AlbumPatch,
  CookiesFileCheck,
  CoverSource,
  CoverSweep,
  CoverTarget,
  EngineStatus,
  LibraryTree,
  PlayerStatus,
  PoPingResult,
  PoTokenStatus,
  RegistrationStatus,
  Removed,
  Rewritten,
  Settings,
  Snapshot,
  ThemeMode,
  UpdateInfo,
  WhatsNewStatus,
  YouTubeDiagnostics,
  YouTubeTestResult,
} from './types';

export type JobList = 'active' | 'finished';

/** A failed call rejects with the Rust error, serialized. */
export interface RitsuError {
  code: string;
  message: string;
}

/** The user-facing message of anything a call threw. */
export function messageOf(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const { message } = error as { message?: unknown };
    if (typeof message === 'string' && message.trim()) {
      return message;
    }
  }
  return String(error);
}

export const api = {
  snapshot: () => invoke<Snapshot>('get_snapshot'),

  probe: (url: string) => invoke<ProbeResult>('probe', { url }),
  /** Videos of a song, for finding whom it was originally by: the candidates, the ones named most often first. */
  findOriginalArtists: (title: string) =>
    invoke<OriginalArtistCandidate[]>('find_original_artists', { title }),
  /** Tracks MusicBrainz holds that may be this one, the ones that say most about them first. The video's length, when known, tells one take from another. */
  lookupTrack: (title: string, artist?: string, durationSec?: number) =>
    invoke<TrackMatch[]>('lookup_track', { title, artist, durationSec }),
  /** What the album of a match says about itself: its artists, its genres and its cover. */
  lookupRelease: (releaseId: string, releaseGroupId?: string) =>
    invoke<ReleaseDetails>('lookup_release', { releaseId, releaseGroupId }),
  /** The releases MusicBrainz holds that may be the album a list of so many tracks is, the likeliest first. Where the album's artist is named, they are asked for by it too. */
  lookupAlbum: (title: string, trackCount: number, artist?: string) =>
    invoke<AlbumMatch[]>('lookup_album', { title, trackCount, artist }),
  /** Every edition MusicBrainz holds of one release group, the likeliest first. */
  lookupReleaseGroup: (releaseGroupId: string) => invoke<AlbumMatch[]>('lookup_release_group', { releaseGroupId }),
  /** A release's tracks, and what the album says about itself. A release named without its group is asked for it. */
  lookupAlbumRelease: (releaseId: string, releaseGroupId?: string) =>
    invoke<AlbumRelease>('lookup_album_release', { releaseId, releaseGroupId }),
  enqueue: (items: EnqueueItem[]) => invoke<Job[]>('enqueue', { items }),
  enqueuePlaylist: (title: string, entries: PlaylistEntry[]) =>
    invoke<Job[]>('enqueue_playlist', { title, entries }),

  listJobs: (filter: JobList, limit = 100) => invoke<Job[]>('list_jobs', { filter, limit }),
  cancelJob: (id: number) => invoke<Job>('cancel_job', { id }),
  retryJob: (id: number) => invoke<Job>('retry_job', { id }),
  /** Queues each of these downloads again, the failed and cancelled ones; one that is active or done is left as it is. Returns the ones queued again. */
  retryJobs: (ids: number[]) => invoke<Job[]>('retry_jobs', { ids }),
  removeJob: (id: number, deleteFile: boolean) => invoke<Removed>('remove_job', { id, deleteFile }),
  /** Takes each of these off the list at once, deleting the files of those named in `deleteFiles`. Returns how many went, and the files that could not be deleted. */
  removeJobs: (ids: number[], deleteFiles: number[]) => invoke<Removed>('remove_jobs', { ids, deleteFiles }),
  clearHistory: () => invoke<number>('clear_history'),
  /** Looks for the files of finished downloads where they are now; returns how many records changed. Each change arrives as a `jobs://updated` event. */
  reconcileHistory: () => invoke<number>('reconcile_history'),
  /** Plays the file of a finished download, wherever it is now: in the music folder, or where the player put it. */
  openJobFile: (id: number) => invoke<void>('open_job_file', { id }),
  /** Shows the file of a finished download in its folder, wherever it is now. */
  showJobFile: (id: number) => invoke<void>('reveal_job_file', { id }),

  saveSettings: (settings: Settings) => invoke<Settings>('save_settings', { settings }),
  setThemeMode: (mode: ThemeMode) => invoke<void>('set_theme_mode', { mode }),

  engineStatus: () => invoke<EngineStatus>('get_engine_status'),
  engineInstall: (kind: 'ytdlp' | 'ffmpeg') => invoke<void>('engine_install', { kind }),
  engineCheckUpdates: () => invoke<string | null>('engine_check_updates'),

  youtubeDiagnostics: () => invoke<YouTubeDiagnostics>('youtube_diagnostics'),
  potStatus: () => invoke<PoTokenStatus>('pot_status'),
  potInstallPlugin: () => invoke<void>('pot_install_plugin'),
  potInstallServer: () => invoke<void>('pot_install_server'),
  potStart: () => invoke<PoPingResult>('pot_start'),
  potStop: () => invoke<PoTokenStatus>('pot_stop'),
  potPing: (url?: string) => invoke<PoPingResult>('pot_ping', { url: url ?? null }),
  youtubeCheckCookiesFile: (path: string) =>
    invoke<CookiesFileCheck>('youtube_check_cookies_file', { path }),
  youtubeTestSetup: (settings: Settings, testUrl?: string) =>
    invoke<YouTubeTestResult>('youtube_test_setup', { settings, testUrl: testUrl ?? null }),

  whatsNewStatus: () => invoke<WhatsNewStatus>('whats_new_status'),
  whatsNewMarkSeen: () => invoke<void>('whats_new_mark_seen'),

  libraryScan: () => invoke<LibraryTree>('library_scan'),
  libraryAlbum: (path: string) => invoke<AlbumDetail>('library_album', { path }),
  /** The front cover of one file as a `data:` URL, or `null`. */
  libraryCover: (path: string) => invoke<string | null>('library_cover', { path }),
  libraryWriteTags: (path: string, meta: TrackMeta, cover: CoverMark) =>
    invoke<Rewritten>('library_write_tags', { path, meta, cover }),
  /** Sets or removes a cover; returns how many files were changed. */
  librarySetCover: (target: CoverTarget, source: CoverSource) =>
    invoke<number>('library_set_cover', { target, source }),
  libraryEditAlbum: (path: string, patch: AlbumPatch) =>
    invoke<AlbumEdit>('library_edit_album', { path, patch }),
  /** Marks the tracks whose title says they are covers, in one folder or in the whole library. */
  libraryMarkCovers: (folder: string | null) =>
    invoke<CoverSweep>('library_mark_covers', { folder }),
  /** Numbers an album's tracks in the given order; returns where each file ended up. */
  libraryReorder: (path: string, order: string[]) =>
    invoke<Rewritten[]>('library_reorder', { path, order }),
  openFile: (path: string) => invoke<void>('open_file', { path }),
  revealFile: (path: string) => invoke<void>('reveal_file', { path }),
  openLibraryFolder: () => invoke<void>('open_library_folder'),
  /** Whether the player's library is there to be asked where files it moved went. */
  playerStatus: () => invoke<PlayerStatus>('get_player_status'),

  registration: () => invoke<RegistrationStatus>('get_registration'),
  registerBrowser: () => invoke<RegistrationStatus>('register_browser'),
  unregisterBrowser: () => invoke<void>('unregister_browser'),

  /** The newest release of Ritsu, when one is newer than this app. */
  updateCheck: () => invoke<UpdateInfo | null>('update_check'),
  /**
   * Downloads that release, checks its signature and runs the installer,
   * reporting `update://progress` events. On Windows the installer then
   * replaces the app and starts the new version, so the window goes away.
   */
  updateInstall: () => invoke<void>('update_install'),
};
