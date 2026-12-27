/** Shapes the desktop app exchanges with its Rust half, beyond the shared protocol. */

import type { CoverMark, TrackMeta } from '@ritsu/protocol';

export type AudioQuality = 'vbr0' | 'k320' | 'k192' | 'k128';

export type ThemeMode = 'system' | 'light' | 'dark';

export type CookieMode = 'off' | 'browser' | 'file';

export type CookieBrowser =
  | 'firefox'
  | 'chrome'
  | 'edge'
  | 'brave'
  | 'vivaldi'
  | 'opera'
  | 'chromium';

export interface YouTubeCookies {
  mode: CookieMode;
  browser: CookieBrowser | null;
  profile: string | null;
  container: string | null;
  filePath: string | null;
}

export type PoTokenMode = 'off' | 'managedNode' | 'external';

export interface PoTokenSettings {
  mode: PoTokenMode;
  externalUrl: string;
}

export interface Settings {
  /** The music library folder, or `null` until the user picks one. */
  libraryDir: string | null;
  /** How finished files are laid out inside the library folder. */
  layoutTemplate: string;
  audioQuality: AudioQuality;
  themeMode: ThemeMode;
  useSystemAccent: boolean;
  notifications: boolean;
  /** Extra Chrome extension ids allowed to talk to the app. */
  chromeExtensionIds: string[];
  /** Re-register the browser integration on every start. */
  autoRegisterHost: boolean;
  /** Also keep each album's cover as `cover.jpg` in its folder. */
  saveAlbumArtFile: boolean;
  /** Look for a newer version of Ritsu shortly after the app starts. */
  checkForUpdates: boolean;
  /** Pace YouTube requests and pause between consecutive tracks in an album. */
  youtubeSlowMode: boolean;
  /** Optional browser or cookies.txt sign-in for YouTube. */
  youtubeCookies: YouTubeCookies;
  /** Optional PO Token generator for YouTube. */
  youtubePoToken: PoTokenSettings;
}

/** What taking downloads off the list came to. */
export interface Removed {
  /** How many were taken off. */
  removed: number;
  /** The files that could not be deleted when their deletion was asked for, by path. */
  undeleted: string[];
}

/** A newer release of the app, as the update manifest describes it. */
export interface UpdateInfo {
  version: string;
  /** The day the release was published, as `YYYY-MM-DD`, when it says so. */
  date: string | null;
  notes: string | null;
}

/** How far the download of an update has got. */
export interface UpdateProgress {
  received: number;
  /** `null` until the server has told the size; the event for a complete download always has it. */
  total: number | null;
}

export type EngineKind = 'ytdlp' | 'ffmpeg';

export type EnginePhase = 'download' | 'verify' | 'extract' | 'done' | 'failed';

export interface EngineProgress {
  kind: EngineKind;
  phase: EnginePhase;
  received: number;
  total: number | null;
  message: string | null;
}

export interface ComponentInfo {
  path: string;
  version: string | null;
  /** `app` when the app downloaded it, `path` when found on the PATH. */
  source: 'app' | 'path';
}

export interface EngineStatus {
  ytdlp: ComponentInfo | null;
  ffmpeg: ComponentInfo | null;
  ready: boolean;
  /** The component being installed or updated right now. */
  busy: EngineKind | null;
  /** Why the last install or update failed, if it did. */
  lastError: string | null;
  /** A newer yt-dlp release than the installed one, when the last check found one. */
  ytdlpUpdate: string | null;
}

/** The translucent material behind the window, when Windows offers one. */
export type Backdrop = 'mica' | 'acrylic' | 'none';

export interface AppInfo {
  version: string;
  dev: boolean;
  dataDir: string;
  configDir: string;
  /** The Windows accent color as `#rrggbb`, when one can be read. */
  accent: string | null;
  backdrop: Backdrop;
}

export interface ManifestPaths {
  chrome: string;
  firefox: string;
}

export interface RegistrationStatus {
  hostName: string;
  exePath: string;
  manifests: ManifestPaths;
  /** Every Chrome extension allowed to talk to the app, as origins. */
  chromeOrigins: string[];
  firefoxExtensionId: string;
  /** True when both browsers' registry entries point at up-to-date manifests. */
  registered: boolean;
  /** What is wrong, when `registered` is false. */
  problems: string[];
}

export interface Snapshot {
  app: AppInfo;
  settings: Settings;
  engine: EngineStatus;
  registration: RegistrationStatus;
  activeJobs: number;
}

/** Whether a player's library is there to be asked where files it moved went. */
export interface PlayerStatus {
  /** Whether the player is on this machine, its library where it is kept. */
  found: boolean;
  /** How many tracks the library holds, when it could be read. */
  tracks: number | null;
}

// -- Library -----------------------------------------------------------------

export interface TrackRef {
  /** Relative to the library folder, with `/` separators. */
  path: string;
  fileName: string;
  /** From the file name; tags are only read when an album is opened. */
  title: string;
}

export interface AlbumNode {
  name: string;
  path: string;
  tracks: TrackRef[];
}

export interface ArtistNode {
  name: string;
  path: string;
  albums: AlbumNode[];
}

export interface LibraryTree {
  root: string;
  artists: ArtistNode[];
  /** Files sitting loose in the library folder. */
  unsorted: TrackRef[];
}

export interface TrackView {
  path: string;
  fileName: string;
  meta: TrackMeta;
  durationSec: number | null;
  /** Whether the file's tags say it is a cover of someone else's song. */
  isCover: boolean;
  /** Whom it was originally by, when the tags say. */
  originalArtist: string;
}

/** What a search for covers came to. */
export interface CoverSweep {
  /** Files that were looked at. */
  scanned: number;
  /** Files that were not marked as covers and are now. */
  marked: number;
  /** Covers that were already marked and gained or changed their original artist. */
  updated: number;
  /** Files that could not be read or written. */
  failed: number;
  /** Why the first of those failed. */
  firstError: string | null;
}

export interface AlbumDetail {
  path: string;
  name: string;
  artist: string;
  year: number | null;
  genre: string;
  /** A `data:` URL of the front cover, when one of the tracks has it. */
  cover: string | null;
  tracks: TrackView[];
}

/** Where a retagged file ended up. */
export interface Rewritten {
  oldPath: string;
  newPath: string;
  fileName: string;
}

/** Where a new cover comes from. */
export type CoverSource =
  | { kind: 'file'; path: string }
  | { kind: 'clipboard' }
  | { kind: 'url'; url: string }
  | { kind: 'remove' };

/** Whether a cover is set for one track or for every track of an album. */
export type CoverTarget =
  | { kind: 'album'; path: string }
  | { kind: 'track'; path: string };

/** Changes applied to every track of an album; a field left out is left alone. */
export interface AlbumPatch {
  album?: string;
  albumArtist?: string;
  /** `0` clears the year. */
  year?: number;
  genre?: string;
  /** What every track is to say about being a cover; left out, each keeps what it says. */
  cover?: CoverMark;
}

/** What came of editing an album. */
export interface AlbumEdit {
  files: number;
  /** The album's folder afterwards, in case its tracks were re-filed. */
  albumPath: string;
}

// -- YouTube access & What's New ---------------------------------------------

export type JsRuntimeKind = 'deno' | 'node';

export interface JsRuntimeInfo {
  kind: JsRuntimeKind;
  path: string;
  version: string;
  /** True when the runtime meets yt-dlp's minimum version (Deno >= 2.3, Node >= 22). */
  supported: boolean;
  /** Why it is on PATH but could not be asked for its version: it is installed and does not run. */
  problem: string | null;
}

export interface BrowserProfile {
  browser: CookieBrowser;
  /** Directory or profile name passed to yt-dlp `--cookies-from-browser`. */
  id: string;
  /** Human-friendly profile name for display. */
  label: string;
  isDefault: boolean;
  /** Whether the profile holds a cookie database. One that does not was never used. */
  hasCookies: boolean;
}

export interface PoPingResult {
  reachable: boolean;
  version: string | null;
  uptimeSec: number | null;
  error: string | null;
}

export interface PoTokenStatus {
  pinnedVersion: string;
  pluginInstalled: boolean;
  pluginPath: string;
  serverInstalled: boolean;
  serverDir: string;
  managedRunning: boolean;
  managedUrl: string | null;
  busy: boolean;
  lastError: string | null;
}

export type PotPhase = 'download' | 'verify' | 'extract' | 'npm' | 'build' | 'done' | 'failed';

export interface PotProgress {
  target: 'plugin' | 'server';
  phase: PotPhase;
  message: string | null;
}

export interface YouTubeDiagnostics {
  node: JsRuntimeInfo | null;
  deno: JsRuntimeInfo | null;
  npmAvailable: boolean;
  jsRuntime: JsRuntimeInfo | null;
  profiles: BrowserProfile[];
  pot: PoTokenStatus;
}

export interface CookiesFileCheck {
  ok: boolean;
  youtubeCookies: number;
  message: string;
}

export interface YouTubeCheckItem {
  id: string;
  label: string;
  ok: boolean;
  detail: string;
}

export interface YouTubeTestResult {
  ok: boolean;
  checks: YouTubeCheckItem[];
}

export interface WhatsNewStatus {
  currentVersion: string;
  lastSeenVersion: string | null;
}
