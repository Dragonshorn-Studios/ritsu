/**
 * Which site a link leads to, as its address says, and the small things both
 * apps need to read from a link. The Rust core decides the same from the same
 * address (`crates/ritsu-core/src/util.rs`), which has the matching tests.
 */

export type Site = 'youtube' | 'soundcloud';

const HOSTS: Record<Site, readonly string[]> = {
  youtube: [
    'youtube.com',
    'www.youtube.com',
    'm.youtube.com',
    'music.youtube.com',
    'youtube-nocookie.com',
    'www.youtube-nocookie.com',
    'youtu.be',
    'www.youtu.be',
  ],
  soundcloud: ['soundcloud.com', 'www.soundcloud.com', 'm.soundcloud.com', 'on.soundcloud.com'],
};

/** `true` for text that is plainly an http(s) address. */
export function looksLikeLink(text: string): boolean {
  return /^https?:\/\/\S+$/i.test(text.trim());
}

/** The link as a parsed address, or `null` when it is no http(s) address. */
export function parseLink(raw: string): URL | null {
  try {
    const url = new URL(raw.trim());
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

/** The host of an address as a site is known by it: in lower case, without the dot some addresses end in. */
function hostOf(url: URL): string {
  return url.hostname.toLowerCase().replace(/\.$/, '');
}

/** The site a link leads to; `null` for any other. */
export function siteOf(link: string): Site | null {
  const url = parseLink(link);
  if (!url) {
    return null;
  }
  const host = hostOf(url);
  return (Object.keys(HOSTS) as Site[]).find((site) => HOSTS[site].includes(host)) ?? null;
}

/**
 * The one spelling of a SoundCloud address, as the app keeps a track's:
 * without `www.` or `m.`, and without what follows the address, as the
 * `?in=<set>` SoundCloud adds to a track opened from a set and the `utm_`
 * marks of a share. A private track keeps its token, which is part of the
 * path. A short link cannot be spelled out without asking SoundCloud, so it
 * has none here: `null` for it, and for any other address.
 */
export function soundcloudAddress(link: string): string | null {
  const url = parseLink(link);
  if (!url || siteOf(link) !== 'soundcloud' || hostOf(url) === 'on.soundcloud.com') {
    return null;
  }
  return `https://soundcloud.com${url.pathname.replace(/\/+$/, '')}`;
}

/** Said of an app too old to know its way around SoundCloud. */
export const SOUNDCLOUD_TOO_OLD = 'This Ritsu is too old for SoundCloud. Update it.';

/**
 * What to say when the app is too old for the site a link leads to; `null`
 * when it is not. The app names the sites it knows when it answers a ping
 * (`Pong.sites`). One from before any but YouTube names none, and would read
 * another site's link as it reads any other site's: a 30-second preview for a
 * track, and the uploader's picture for its artwork.
 */
export function tooOldFor(sites: readonly string[] | undefined, link: string): string | null {
  // Every app knows YouTube.
  if (siteOf(link) !== 'soundcloud') {
    return null;
  }
  return sites?.includes('soundcloud') ? null : SOUNDCLOUD_TOO_OLD;
}

/**
 * What to call a SoundCloud set by until SoundCloud is asked what it is
 * called: the last word of its address, with its hyphens read as spaces.
 */
export function setWord(address: string): string {
  const title = parseLink(address)?.pathname.split('/').filter(Boolean).pop();
  return title ? title.replace(/-/g, ' ') : 'the set';
}
