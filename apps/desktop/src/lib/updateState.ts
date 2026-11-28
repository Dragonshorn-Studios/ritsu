/**
 * Where looking for and installing a newer version of Ritsu stands, and the
 * rules by which that changes. They are plain functions, so that they can be
 * tested without a window; `ritsu` applies them to the state it shares.
 */
import type { UpdateInfo, UpdateProgress } from './types';

export type UpdateState =
  | { status: 'idle' }
  | { status: 'checking' }
  | { status: 'current' }
  | { status: 'available'; info: UpdateInfo }
  | { status: 'downloading'; received: number; total: number | null }
  | { status: 'installing' }
  /** Only a check the user asked for reports that it failed. */
  | { status: 'failed'; message: string };

/** The event the Rust half reports the download of an update on. */
export const PROGRESS_EVENT = 'update://progress';

/** How long after start-up the automatic look for a newer version begins. */
export const AUTOMATIC_CHECK_DELAY = 4000;

/** True while an update is being looked for, downloaded or installed. */
export function isBusy(state: UpdateState): boolean {
  return state.status === 'checking' || state.status === 'downloading' || state.status === 'installing';
}

/** What the next report of the download makes of the state. */
export function withProgress(state: UpdateState, progress: UpdateProgress): UpdateState {
  if (state.status !== 'downloading') {
    // Nothing is being downloaded as far as the window knows, or the download
    // is over. A report that still arrives must not bring back a bar, or a
    // button that starts a second download.
    return state;
  }
  // The report of a complete download always carries the size.
  return progress.total !== null && progress.received >= progress.total
    ? { status: 'installing' }
    : { status: 'downloading', received: progress.received, total: progress.total };
}

/**
 * Whether a look for a newer version may start now. The automatic one, which
 * fires on a timer, only runs while nothing has been looked for yet: it must
 * never cut across a download the user started in the meantime.
 */
export function mayCheck(state: UpdateState, automatic: boolean): boolean {
  if (isBusy(state)) {
    return false;
  }
  return !automatic || state.status === 'idle';
}

/**
 * The state once a look has answered. A look the user asked for says when it
 * failed; the one Ritsu makes on its own stays quiet, since not reaching the
 * manifest is no news to anyone who did not ask.
 */
export function afterLook(
  automatic: boolean,
  outcome: { info: UpdateInfo | null } | { message: string },
): UpdateState {
  if ('info' in outcome) {
    return outcome.info ? { status: 'available', info: outcome.info } : { status: 'current' };
  }
  return automatic ? { status: 'idle' } : { status: 'failed', message: outcome.message };
}

/** Whether Ritsu should look for a new version on its own after starting. */
export function checksOnItsOwn(setup: {
  checkForUpdates: boolean;
  development: boolean;
  /** True while the first run is still being set up. */
  firstRun: boolean;
}): boolean {
  // A development build must not be replaced by a release, and a first run
  // has other things on its mind.
  return setup.checkForUpdates && !setup.development && !setup.firstRun;
}
