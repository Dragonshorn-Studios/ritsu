/**
 * A release of MusicBrainz, the open music database, given by hand: by the
 * link to its page, or by its id, when a search does not find it, as a title
 * many albums share is not told apart by its words. What such a link names,
 * how it is asked for, and how one track of a release fills a form's tags.
 */
import type { AlbumMatch, AlbumRelease, AlbumTrack, TrackMeta } from './index';
import { folded } from './album';

/** A MusicBrainz id as a link writes it: eight, four, four, four and twelve hexadecimal digits. */
const MBID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** How far, in seconds, a video's length may be from a track's for the two to be the same recording. */
const NEAR = 5;

/** What a link or an id names on MusicBrainz. */
export type MusicBrainzTarget =
  /** A release, as the link to its page names it; a link to its track list names it too. */
  | { kind: 'release'; id: string }
  /** A release group: its editions, one of which is chosen. */
  | { kind: 'group'; id: string }
  /** An id and nothing more: it is tried as a release, then as a release group. */
  | { kind: 'id'; id: string }
  /** The page of a recording or of an artist, which names no release to fill anything from. */
  | { kind: 'recording' | 'artist'; id: string };

/**
 * What `text` names on MusicBrainz: the link to a release's page, to its
 * track list or to a release group's page, with or without the name that
 * follows the id there, with or without the scheme; or an id on its own. The
 * page of a recording or of an artist is told apart, that it can be said to
 * name no release. `null` for anything else: another site's link, a link to
 * some other page of MusicBrainz, or words.
 */
export function musicbrainzTarget(text: string): MusicBrainzTarget | null {
  const said = text.trim().toLowerCase();
  if (MBID.test(said)) {
    return { kind: 'id', id: said };
  }
  let page: URL;
  try {
    page = new URL(/^[a-z][a-z0-9+.-]*:/i.test(said) ? said : `https://${said}`);
  } catch {
    return null;
  }
  if (page.protocol !== 'http:' && page.protocol !== 'https:') {
    return null;
  }
  const host = page.hostname;
  if (host !== 'musicbrainz.org' && !host.endsWith('.musicbrainz.org')) {
    return null;
  }
  const parts = page.pathname.split('/').filter(Boolean);
  for (let at = 0; at + 1 < parts.length; at += 1) {
    const id = parts[at + 1]!;
    if (!MBID.test(id)) {
      continue;
    }
    switch (parts[at]) {
      case 'release':
      case 'tracklist':
        return { kind: 'release', id };
      case 'release-group':
        return { kind: 'group', id };
      case 'recording':
        return { kind: 'recording', id };
      case 'artist':
        return { kind: 'artist', id };
      default:
        return null;
    }
  }
  return null;
}

/** Said of what is neither a link to a release on MusicBrainz nor the id of one. */
export const NOT_A_RELEASE_LINK =
  "That is not a link to a release on MusicBrainz, nor the id of one. Copy the address of the release's page there.";

/** Said of a link to the page of a recording or of an artist, which names no release. */
export function describeOtherPage(kind: 'recording' | 'artist'): string {
  return kind === 'recording'
    ? 'That is the page of a recording, not of a release. Open the release it is on there, and copy the link to that page.'
    : "That is the page of an artist, not of a release. Open the release's own page there, and copy its link.";
}

/** Said of an id by which MusicBrainz knows neither a release nor a release group. */
export const NOTHING_BY_ID =
  "MusicBrainz knows neither a release nor a release group by that id. Check it, or copy the link to the release's page.";

/** Said of a release group of which MusicBrainz lists no release. */
export const NO_EDITIONS = 'MusicBrainz lists no release in that release group.';

/** Said under the releases found for an album's name alone, where no artist is named: the words are many albums', and who it is by, or the release's link, tells them apart. */
export const OTHER_ARTISTS =
  'Not this album? Name who it is by under Album artist, or paste the link to the release on MusicBrainz.';

/** How a release and a release group are asked for, by id. */
export interface MusicBrainzAsk {
  release(releaseId: string): Promise<AlbumRelease>;
  group(releaseGroupId: string): Promise<AlbumMatch[]>;
}

/** What a link or an id was found to be: a release with its tracks, or a release group's editions. */
export type MusicBrainzFound = { release: AlbumRelease } | { editions: AlbumMatch[] };

/** How asking for what a link names ended: with what it is, or with why nothing can be shown. */
export type MusicBrainzAnswer = { found: MusicBrainzFound } | { failure: string };

/**
 * Whether the app's answer says that MusicBrainz knows nothing by an id. Any
 * other failure, of an app that could not be reached or a server that failed,
 * is no answer to go on from.
 */
function unknownId(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'not_found';
}

/**
 * Asks for what a link or an id names. A release comes with its tracks, and a
 * release group with its editions; an id on its own is tried as a release
 * first and as a release group then, and nothing is the answer when
 * MusicBrainz knows neither. What cannot be right in the link, a recording's
 * or an artist's page, is said in words. An ask that fails for any other
 * reason is thrown, as it says nothing of the link: the app could not be
 * reached, or MusicBrainz was too busy.
 */
export async function askMusicBrainz(text: string, ask: MusicBrainzAsk): Promise<MusicBrainzAnswer> {
  const target = musicbrainzTarget(text);
  if (!target) {
    return { failure: NOT_A_RELEASE_LINK };
  }
  if (target.kind === 'recording' || target.kind === 'artist') {
    return { failure: describeOtherPage(target.kind) };
  }
  if (target.kind === 'release') {
    return { found: { release: await ask.release(target.id) } };
  }
  if (target.kind === 'group') {
    const editions = await ask.group(target.id);
    return editions.length > 0 ? { found: { editions } } : { failure: NO_EDITIONS };
  }
  try {
    return { found: { release: await ask.release(target.id) } };
  } catch (error) {
    if (!unknownId(error)) {
      throw error;
    }
  }
  try {
    const editions = await ask.group(target.id);
    return editions.length > 0 ? { found: { editions } } : { failure: NOTHING_BY_ID };
  } catch (error) {
    if (unknownId(error)) {
      return { failure: NOTHING_BY_ID };
    }
    throw error;
  }
}

/**
 * The tags of a track as one track of a release gives them, the one at
 * `index` among the release's: the title and the artists are the track's, as
 * the release spells them; the album, its artists, the year and the genre are
 * the release's, where it says them; the track is numbered by its place
 * among the release's tracks, as a review numbers it. What the release
 * does not say stays as the form had it. The track at no place on the
 * release changes nothing.
 */
export function appliedFromRelease(track: TrackMeta, release: AlbumRelease, index: number): TrackMeta {
  const on = release.tracks[index];
  if (!on) {
    return track;
  }
  return {
    title: on.title,
    artist: on.artists || track.artist,
    album: release.title || track.album,
    albumArtist: release.albumArtists || on.artists || track.albumArtist,
    trackNumber: index + 1,
    year: release.year ?? track.year,
    genre: release.genres[0] ?? track.genre,
  };
}

/**
 * Which track of a release the video is, by index into the release's tracks,
 * for it to be offered first: one whose title is the video's written another
 * way, where they are several the one within five seconds of the video's
 * length; else the only one whose title is the video's with something said
 * before or after it; else the only one within five seconds of the video's
 * length. `null` when the video's title says nothing, when nothing says, and
 * when several say alike. Accents are no difference.
 */
export function likelyTrackOf(release: AlbumRelease, title: string, durationSec: number | null): number | null {
  const wanted = folded(title);
  if (wanted === '') {
    return null;
  }
  const tracks = release.tracks.map((track, index) => ({ track, index }));
  const within = ({ track }: { track: AlbumTrack; index: number }): boolean =>
    durationSec !== null && track.lengthSec !== null && Math.abs(track.lengthSec - durationSec) <= NEAR;
  const same = tracks.filter(({ track }) => folded(track.title) === wanted);
  if (same.length === 1) {
    return same[0]!.index;
  }
  if (same.length > 1) {
    // Several say the same; the video's length tells one from another, where it tells of one only.
    const alike = same.filter(within);
    return alike.length === 1 ? alike[0]!.index : null;
  }
  // Either says what the other does with something before or after it, as a
  // video's title names the channel, or a track's says "(Instrumental)".
  const part = tracks.filter(({ track }) => {
    const said = folded(track.title);
    return said.startsWith(wanted) || said.endsWith(wanted) || wanted.startsWith(said) || wanted.endsWith(said);
  });
  if (part.length === 1) {
    return part[0]!.index;
  }
  const byTime = tracks.filter(within);
  return byTime.length === 1 ? byTime[0]!.index : null;
}
