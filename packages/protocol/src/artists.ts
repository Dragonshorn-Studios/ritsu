/**
 * A field that can name several artists, the artist and the album artist,
 * lists them between semicolons, as MediaMonkey does: "Linkin Park; Jay-Z"
 * is two artists. Nothing else separates them, so "Earth, Wind & Fire" and
 * "AC/DC" are one name each.
 *
 * The app writes the names apart in the file's tag, so a player that knows
 * several artists lists the track under each of them. The same rules are
 * `split_values`, `join_values` and `first_value` in `crates/ritsu-core/src/model.rs`.
 */
import { sameArtist } from './cover';

const SEPARATOR = ';';
const JOINED = '; ';

/** One name as a field keeps it: single spaces, nothing round it. */
function tidy(name: string): string {
  return name.trim().replace(/\s+/g, ' ');
}

/** The artists a field names: trimmed, and without the empty ones. */
export function splitArtists(text: string): string[] {
  return text
    .split(SEPARATOR)
    .map(tidy)
    .filter((name) => name !== '');
}

/** Several artists as the text of a field, in order and without the empty ones. */
export function joinArtists(names: readonly string[]): string {
  return names
    .map(tidy)
    .filter((name) => name !== '')
    .join(JOINED);
}

/** The first of the artists a field names, which is the one that names a folder. */
export function firstArtist(text: string): string {
  return splitArtists(text)[0] ?? '';
}

/** Whether a field names anyone at all. */
export function hasArtists(text: string): boolean {
  return splitArtists(text).length > 0;
}

/** Whether someone is among the artists a field names, as [`sameArtist`](./cover) compares names. */
export function isAmongArtists(candidate: string, artists: string): boolean {
  return splitArtists(artists).some((name) => sameArtist(candidate, name));
}

/** What a form says under a field that can name several artists. */
export const ARTISTS_HINT = 'Several artists: separate them with ;';
