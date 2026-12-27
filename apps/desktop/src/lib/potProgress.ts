import type { PotProgress } from './types';

/** A toast: what it says and how it looks. */
export interface Notice {
  text: string;
  intent: 'info' | 'success' | 'error';
}

/**
 * What the user is told of a PO Token install as it goes: nothing while it
 * runs (the wizard and Settings show that), and one toast for how it ended.
 */
export function potNotice(progress: PotProgress): Notice | null {
  if (progress.phase !== 'done' && progress.phase !== 'failed') {
    return null;
  }
  const what = progress.target === 'server' ? 'PO Token server' : 'PO Token yt-dlp plugin';
  if (progress.phase === 'done') {
    return { text: `${what} is installed`, intent: 'success' };
  }
  return { text: progress.message ?? `Could not install ${what}.`, intent: 'error' };
}
