/**
 * Recognising YouTube links. Mirrors `classify_url` and `youtube_video_id` in
 * the Rust core (`crates/ritsu-core/src/util.rs`), which has the matching
 * tests.
 */

export type LinkKind = 'video' | 'playlist' | 'other';

const HOSTS = [
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtube-nocookie.com',
  'www.youtube-nocookie.com',
  'youtu.be',
  'www.youtu.be',
];

/** The addresses the context menu is offered on. */
export const YOUTUBE_MATCH_PATTERNS = ['*://*.youtube.com/*', '*://youtu.be/*'];

/** `true` for text that is plainly an http(s) address. */
export function looksLikeLink(text: string): boolean {
  return /^https?:\/\/\S+$/i.test(text.trim());
}

function parse(raw: string): URL | null {
  try {
    const url = new URL(raw.trim());
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

/** What a link points at, decided from the address alone. */
export function classifyLink(raw: string): LinkKind {
  const url = parse(raw);
  if (!url) {
    return 'other';
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!HOSTS.includes(host)) {
    return 'other';
  }
  const path = url.pathname.replace(/\/+$/, '');
  if (host === 'youtu.be' || host === 'www.youtu.be') {
    return path === '' ? 'other' : 'video';
  }
  if (path === '/playlist' && url.searchParams.has('list')) {
    return 'playlist';
  }
  const pages = ['/watch', '/shorts', '/embed', '/live', '/clip'];
  return pages.some((page) => path === page || path.startsWith(`${page}/`)) ? 'video' : 'other';
}

/** YouTube's video id from a link, when it has one. */
export function videoId(raw: string): string | null {
  const url = parse(raw);
  if (!url) {
    return null;
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!HOSTS.includes(host)) {
    return null;
  }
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

/**
 * The key a page's answers are kept under. The kind of page decides what the
 * app is asked, so it decides the key: a playlist through its id, however
 * else its link is spelled, and a video through its id, or by its address
 * when the link carries none. A video's answer depends on whether its link
 * named a playlist besides it, so that is part of the key too: the same
 * video with and without a list is not the same question.
 */
export function pageKey(link: string): string {
  const url = parse(link);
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
