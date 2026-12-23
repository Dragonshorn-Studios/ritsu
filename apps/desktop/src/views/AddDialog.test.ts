import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ProbeResult, TrackMeta } from '@ritsu/protocol';
import { describe, expect, it, vi } from 'vitest';

import { AddDialog } from './AddDialog';

// The forms inside read the settings from the app's shared state, which
// starts up with the window and cannot be rendered on its own.
vi.mock('../lib/ritsu', () => ({
  useRitsu: () => ({
    settings: { layoutTemplate: '{album_artist}/{album}/{track} - {title}' },
    notify: () => undefined,
    report: () => undefined,
  }),
}));

// Fluent draws a dialog's surface through a portal, which a static render
// leaves out. A plain element in its place shows what the dialog puts inside.
// It needs no gate of its own: `Dialog` mounts no surface while closed, which
// "shows nothing while closed" below holds the real one to.
vi.mock('@fluentui/react-components', async (original) => ({
  ...(await original<typeof import('@fluentui/react-components')>()),
  DialogSurface: ({ children }: { children?: ReactNode }) => createElement('div', { role: 'dialog' }, children),
}));

const meta: TrackMeta = {
  title: 'Never Gonna Give You Up',
  artist: 'Rick Astley',
  album: '',
  albumArtist: '',
  trackNumber: null,
  year: null,
  genre: '',
};

const video: ProbeResult = {
  kind: 'track',
  url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  videoId: 'dQw4w9WgXcQ',
  title: 'Rick Astley - Never Gonna Give You Up (Official Video)',
  track: meta,
  durationSec: 213,
  thumbnail: null,
  channel: 'Rick Astley',
  playlist: null,
};

const entries = ['Never Gonna Give You Up', 'Together Forever'].map((title, index) => ({
  url: `https://www.youtube.com/watch?v=video${index}0000`,
  title: `Rick Astley - ${title} (Official Video)`,
  channel: 'Rick Astley',
  durationSec: 213,
  track: null,
}));

const playlist: ProbeResult = {
  kind: 'playlist',
  url: 'https://www.youtube.com/playlist?list=PLrAXtmErZgOeiKm4sgNOknGvNjby9efdf',
  title: 'Example playlist',
  count: entries.length,
  truncated: false,
  entries,
};

/** A link to one video of an album, which offers the whole album first. */
const album: ProbeResult = {
  ...video,
  playlist: {
    ...playlist,
    url: 'https://www.youtube.com/playlist?list=OLAK5uy_example',
    title: 'Whenever You Need Somebody',
  },
};

/**
 * The dialog as the render that opens it shows it: static markup is one
 * render alone, without anything an effect adds afterwards.
 */
const openedWith = (result: ProbeResult | null) =>
  renderToStaticMarkup(createElement(AddDialog, { result, onClose: () => undefined }));

describe('the add dialog', () => {
  it.each([
    // The last column is found only in the form that should open.
    ['a video', video, 'Download MP3'],
    ['a playlist', playlist, 'Download playlist'],
    ['a video with its album', album, 'Drag to put the tracks in order'],
  ])('opens %s with its form already inside', (_, result, found) => {
    // A dialog that opens empty takes the focus onto itself, and its focus
    // trap is never armed after that: every field clicked in it gives the
    // focus up again a moment later. The form has to be there from the start.
    const html = openedWith(result);
    expect(html).toContain(`role="dialog"`);
    expect(html).toContain(found);
    expect(html).toContain('<input');
  });

  it('shows nothing while closed', () => {
    // The real `Dialog`'s doing, not the stand-in's: it mounts no surface
    // while closed, whatever the stand-in would render.
    expect(openedWith(null)).not.toContain('role="dialog"');
  });

  it('says how to name several artists, in the video form and in the review', () => {
    // Once under the artist and once under the album artist.
    expect(openedWith(video).match(/Several artists: separate them with ;/g)).toHaveLength(2);
    expect(openedWith(playlist)).toContain('Several artists: separate them with ;');
  });

  it('says why a track of a playlist cannot be downloaded, which turns red without a word otherwise', () => {
    const first = entries.map((entry, at) =>
      at === 0 ? { ...entry, track: { ...meta, artist: ' ; ' } } : entry,
    );
    const nameless = { ...playlist, entries: first };
    // Under the one track with no artist, and under no other.
    expect(openedWith(nameless).match(/The track needs an artist\./g)).toHaveLength(1);
    expect(openedWith(playlist)).not.toContain('The track needs an artist.');
  });

  it('offers to look a video up on MusicBrainz, where a playlist has no tags of one track to fill', () => {
    expect(openedWith(video)).toContain('Look up on MusicBrainz');
    // Until a match is chosen, the video's thumbnail is what is shown.
    expect(openedWith(video)).not.toContain('Video thumbnail');
    expect(openedWith(playlist)).not.toContain('Look up on MusicBrainz');
  });
});
