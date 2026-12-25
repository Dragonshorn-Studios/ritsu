/**
 * What the user chose about seeing a batch's tracks, by batch. Kept for as
 * long as the window is open, wherever else it looks meanwhile: a view's own
 * state would not be, as the view is left and made again on each change.
 */
const chosen = new Map<string, boolean>();

/** What was chosen for a batch: nothing until the user chooses, and from then on its state alone no longer says. */
export function tracksChoice(batch: string): boolean | undefined {
  return chosen.get(batch);
}

/** Keeps what the user chose for a batch: whether its tracks are shown. */
export function chooseTracks(batch: string, shown: boolean): void {
  chosen.set(batch, shown);
}
