/**
 * Saying before a download that a track is a cover, and whom the song was
 * originally by. The app works a hint out from the titles; these turn the
 * controls of a form, which start from that hint, into what a download is
 * asked to mark the file as. Shared by the app's dialog and the extension's
 * popup.
 */
import type { CoverHint, CoverMark } from './index';

/** The cover controls of a form as they start out: what the app worked out from the titles. */
export function coverFrom(hint: CoverHint | null | undefined): CoverMark {
  return { isCover: hint != null, originalArtist: hint?.originalArtist ?? '' };
}

/** Whether two names are the same artist, ignoring case, spaces and punctuation. */
export function sameArtist(one: string, other: string): boolean {
  const squish = (name: string) => name.replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();
  const a = squish(one);
  return a !== '' && a === squish(other);
}

/** The controls after the checkbox was changed: unticked, there is no one for it to be originally by. */
export function coverTicked(cover: CoverMark, isCover: boolean): CoverMark {
  return isCover ? { ...cover, isCover: true } : { isCover: false, originalArtist: '' };
}

/** The controls after the original artist was changed: naming one makes it a cover. */
export function coverCredited(cover: CoverMark, originalArtist: string): CoverMark {
  return { ...cover, isCover: true, originalArtist };
}

/**
 * What a download is asked to mark the file as. Nothing when the titles said
 * nothing and the controls still say so, which leaves the app to work it
 * out from them, so that a title edited afterwards counts as much as before.
 * Whatever the titles said, the controls' word is sent, so that a mark
 * confirmed on an earlier download is kept through a form opened from it;
 * an unticked cover stays unticked, whatever the title says.
 */
export function coverAsked(cover: CoverMark, hint: CoverHint | null | undefined): CoverMark | undefined {
  const asked: CoverMark = {
    isCover: cover.isCover,
    originalArtist: cover.isCover ? cover.originalArtist.trim() : '',
  };
  return hint == null && !asked.isCover ? undefined : asked;
}
