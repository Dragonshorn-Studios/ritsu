/**
 * Recognising the links Ritsu can take, YouTube's and SoundCloud's. Mirrors
 * `classify_url`, `youtube_video_id` and `set_beside_soundcloud` in the Rust
 * core (`crates/ritsu-core/src/util.rs`), which has the matching tests. Which
 * site a link leads to is `siteOf`'s to say, and a SoundCloud address is
 * spelled one way by `soundcloudAddress`, both in the protocol.
 */
import { parseLink, siteOf, soundcloudAddress } from '@ritsu/protocol';

export { looksLikeLink } from '@ritsu/protocol';

/** A track (a YouTube video or a SoundCloud track), a playlist or a set, or anything else. */
export type LinkKind = 'track' | 'playlist' | 'other';

/** The addresses the context menu is offered on. */
export const LINK_MATCH_PATTERNS = ['*://*.youtube.com/*', '*://youtu.be/*', '*://*.soundcloud.com/*'];

/** What a host is known by: in lower case, without the dot some addresses end in. */
function hostOf(url: URL): string {
  return url.hostname.toLowerCase().replace(/\.$/, '');
}

/** The pages of a SoundCloud user that are lists: what comes after their name in the address is the list, not a track of theirs. */
const SOUNDCLOUD_LISTS = ['tracks', 'albums', 'sets', 'reposts', 'likes', 'spotlight', 'comments'];

/** The pages of one SoundCloud track that are about it without being it. */
const SOUNDCLOUD_TRACK_PAGES = ['albums', 'sets', 'recommended'];

/** What SoundCloud puts in an address: letters, digits, `_` and `-`. */
function isSlug(part: string): boolean {
  return /^[a-z0-9_-]+$/i.test(part);
}

/**
 * What a link to SoundCloud's own site points at. A short link can lead to a
 * track or to a set, and only SoundCloud knows which, so it passes for a
 * track until the app has looked. A radio station is neither.
 */
function classifySoundcloud(host: string, path: string): LinkKind {
  if (host === 'on.soundcloud.com') {
    return path === '' ? 'other' : 'track';
  }
  const parts = path.split('/').filter(Boolean);
  // "<user>/sets/<title>", under a user or under SoundCloud's charts.
  if (parts.length >= 3 && parts[1] === 'sets') {
    return 'playlist';
  }
  // After a user's name, a list of theirs is no track of theirs.
  const isTrack = (user: string, title: string): boolean => isSlug(user) && isSlug(title) && !SOUNDCLOUD_LISTS.includes(title);
  if (parts.length === 2 && isTrack(parts[0]!, parts[1]!)) {
    return 'track';
  }
  // "<user>/<track>/<token>" for a private track; a page about the track is
  // no token of it.
  if (parts.length === 3 && isTrack(parts[0]!, parts[1]!) && !SOUNDCLOUD_TRACK_PAGES.includes(parts[2]!)) {
    return 'track';
  }
  return 'other';
}

/** What a link points at, decided from the address alone. */
export function classifyLink(raw: string): LinkKind {
  const url = parseLink(raw);
  if (!url) {
    return 'other';
  }
  const site = siteOf(raw);
  if (site === 'soundcloud') {
    return classifySoundcloud(hostOf(url), url.pathname.replace(/\/+$/, ''));
  }
  if (site !== 'youtube') {
    return 'other';
  }
  const host = hostOf(url);
  const path = url.pathname.replace(/\/+$/, '');
  if (host === 'youtu.be' || host === 'www.youtu.be') {
    return path === '' ? 'other' : 'track';
  }
  if (path === '/playlist' && url.searchParams.has('list')) {
    return 'playlist';
  }
  const pages = ['/watch', '/shorts', '/embed', '/live', '/clip'];
  return pages.some((page) => path === page || path.startsWith(`${page}/`)) ? 'track' : 'other';
}

/**
 * Whether a link is one of SoundCloud's short links with something after its
 * name, as Share copies. It says nothing of what it leads to until it is
 * followed, so it is looked up first wherever a list would be.
 */
export function isShortLink(raw: string): boolean {
  const url = parseLink(raw);
  return !!url && hostOf(url) === 'on.soundcloud.com' && url.pathname.replace(/\/+$/, '') !== '';
}

/** YouTube's video id from a link, when it has one. A SoundCloud track's number is no id to the extension. */
export function videoId(raw: string): string | null {
  const url = parseLink(raw);
  if (!url || siteOf(raw) !== 'youtube') {
    return null;
  }
  const host = hostOf(url);
  const path = url.pathname;
  if (host === 'youtu.be' || host === 'www.youtu.be') {
    const id = path.replace(/^\/+|\/+$/g, '');
    return id !== '' && !id.includes('/') ? id : null;
  }
  const watched = url.searchParams.get('v');
  if (watched) {
    return watched.replace(/\/+$/, '');
  }
  for (const prefix of ['/shorts/', '/embed/', '/live/', '/clip/']) {
    if (path.startsWith(prefix)) {
      const id = path.slice(prefix.length).split('/')[0];
      if (id) {
        return id;
      }
    }
  }
  return null;
}

/** The set a SoundCloud track's link names besides the track, as `<user>/sets/<title>`; `null` when it names none. */
function setBeside(url: URL | null): string | null {
  const named = url?.searchParams.get('in');
  if (!named) {
    return null;
  }
  const at = named.indexOf('/sets/');
  const user = named.slice(0, at);
  const title = named.slice(at + '/sets/'.length);
  return at >= 0 && isSlug(user) && isSlug(title) ? `${user}/sets/${title}` : null;
}

/**
 * The key a page's answers are kept under, and a download is known by. The
 * kind of page decides what the app is asked, so it decides the key: a
 * YouTube playlist through its id, however else its link is spelled; a
 * YouTube video through its id, or by its address when the link carries
 * none; a SoundCloud page through the one spelling of its address. A
 * track's answer depends on whether its link named a playlist or a set
 * besides it, so that is part of the key too: the same track with and
 * without one is not the same question.
 */
export function pageKey(link: string): string {
  const url = parseLink(link);
  if (siteOf(link) === 'soundcloud') {
    const at = soundcloudAddress(link) ?? link.trim();
    const beside = setBeside(url);
    return beside ? `link:${at}+set:${beside}` : `link:${at}`;
  }
  const list = url?.searchParams.get('list');
  if (classifyLink(link) === 'playlist') {
    return `playlist:${list ?? ''}`;
  }
  const id = videoId(link);
  if (!id) {
    return `link:${link.trim()}`;
  }
  return list ? `video:${id}+list:${list}` : `video:${id}`;
}
