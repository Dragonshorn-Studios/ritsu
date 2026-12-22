/**
 * The folder layout, as the app's Rust half applies it. Mirrored here so the
 * interface can show where a file will land before it is downloaded. The Rust
 * version is the one that decides; `crates/ritsu-core/src/library.rs` has the
 * matching tests.
 */
import { firstArtist, type TrackMeta } from '@ritsu/protocol';

export const DEFAULT_TEMPLATE = '{album_artist}/{album}/{track} - {title}';

export const LAYOUT_TOKENS = ['artist', 'album', 'album_artist', 'title', 'track', 'year'] as const;
type LayoutToken = (typeof LAYOUT_TOKENS)[number];

/** Reserves the name of every Windows device file. */
const RESERVED =
  /^(con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(\..*)?$/i;

/** A name that is safe to use as a file or folder name on Windows. */
export function sanitizeComponent(name: string): string {
  let out = name
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/: /g, ' - ')
    .replace(/[<>"'/\\|?*]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[ .]+|[ .]+$/g, '');
  out = Array.from(out).slice(0, 120).join('').replace(/^[ .]+|[ .]+$/g, '');
  if (!out) {
    return 'Untitled';
  }
  return RESERVED.test(out) ? `_${out}` : out;
}

type Part = { token: LayoutToken } | { literal: string };

function parse(segment: string): Part[] | string {
  const parts: Part[] = [];
  let literal = '';
  for (let index = 0; index < segment.length; index += 1) {
    if (segment[index] !== '{') {
      literal += segment[index];
      continue;
    }
    const end = segment.indexOf('}', index);
    if (end < 0) {
      return 'a "{" has no matching "}"';
    }
    const name = segment.slice(index + 1, end);
    if (!(LAYOUT_TOKENS as readonly string[]).includes(name)) {
      return `"{{${name}}}" is not a known placeholder`;
    }
    if (literal) {
      parts.push({ literal });
      literal = '';
    }
    parts.push({ token: name as LayoutToken });
    index = end;
  }
  if (literal) {
    parts.push({ literal });
  }
  return parts;
}

/** Describes the first problem with a layout, or returns `null` if it is fine. */
export function validateLayout(template: string): string | null {
  const trimmed = template.trim();
  if (!trimmed) {
    return 'the layout cannot be empty';
  }
  if (trimmed.startsWith('/') || trimmed.endsWith('/') || trimmed.includes('//')) {
    return 'the layout cannot start or end with "/" or contain "//"';
  }
  if (trimmed.includes('\\')) {
    return 'use "/" to separate folders';
  }
  const segments = trimmed.split('/');
  if (segments.length > 6) {
    return 'use at most 6 folder levels';
  }
  for (const segment of segments) {
    if (segment === '.' || segment === '..') {
      return '"." and ".." cannot be used as names';
    }
    const parts = parse(segment);
    if (typeof parts === 'string') {
      return parts;
    }
    if (!parts.some((part) => 'token' in part)) {
      return `"${segment}" has no placeholder, so every file would get the same name`;
    }
  }
  if (!segments.at(-1)?.includes('{title}')) {
    return 'the last part must contain {title}';
  }
  return null;
}

function tokenValue(token: LayoutToken, meta: TrackMeta): string {
  switch (token) {
    // A field that lists several artists names a folder by the first of them,
    // as a player files an album under its album artist.
    case 'artist':
      return firstArtist(meta.artist);
    case 'album':
      return meta.album;
    // The album's artist, and the track's own when the album has none: a
    // track without an album artist must not fall out of the layout.
    case 'album_artist':
      return firstArtist(meta.albumArtist) || firstArtist(meta.artist);
    case 'title':
      return meta.title;
    case 'track':
      return meta.trackNumber === null ? '' : String(meta.trackNumber).padStart(2, '0');
    case 'year':
      return meta.year === null ? '' : String(meta.year);
    default:
      return '';
  }
}

/**
 * Renders one path segment. Text between two placeholders is kept only when
 * both have a value, so `{track} - {title}` never becomes ` - Song`.
 */
function renderSegment(parts: Part[], meta: TrackMeta): string {
  let out = '';
  let literal = '';
  // `null` until the first token has been rendered.
  let previousHadValue: boolean | null = null;
  for (const part of parts) {
    if ('literal' in part) {
      literal += part.literal;
      continue;
    }
    const value = tokenValue(part.token, meta);
    const hasValue = value !== '';
    const keepLiteral = previousHadValue === null ? hasValue : previousHadValue && hasValue;
    if (keepLiteral) {
      out += literal;
    }
    literal = '';
    out += value;
    previousHadValue = hasValue;
  }
  if (previousHadValue === true) {
    out += literal;
  }
  return out;
}

/** Where a track with these tags is filed, relative to the music folder. */
export function renderLayout(template: string, meta: TrackMeta): string {
  const error = validateLayout(template);
  if (error) {
    return '';
  }
  const parts = template
    .trim()
    .split('/')
    .map((segment) => renderSegment(parse(segment) as Part[], meta))
    .filter((rendered) => rendered.trim() !== '')
    .map(sanitizeComponent);
  return parts.length ? `${parts.join('/')}.mp3` : '';
}
