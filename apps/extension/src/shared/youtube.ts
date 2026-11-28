/**
 * Recognising YouTube links. Mirrors `classify_url` in the Rust core
 * (`crates/ritsu-core/src/util.rs`), which has the matching tests.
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

/** What a link points at, decided from the address alone. */
export function classifyLink(raw: string): LinkKind {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return 'other';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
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
