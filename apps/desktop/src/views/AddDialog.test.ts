import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PlaylistEntry, ProbeResult, TrackMeta } from '@ritsu/protocol';
import { describe, expect, it, vi } from 'vitest';

import { AddDialog, PlaylistReview } from './AddDialog';
import { AlbumLookup } from '../components/AlbumLookup';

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

/** A SoundCloud track as the app describes one: named by its own address, with its artwork for a picture. */
const artwork = 'https://i1.sndcdn.com/artworks-0000-original.jpg';
const soundcloud: ProbeResult = {
  kind: 'track',
  url: 'https://soundcloud.com/forss/flickermood',
  videoId: '293',
  title: 'Flickermood',
  track: {
    ...meta,
    title: 'Flickermood',
    artist: 'Forss',
    album: 'Soulhack',
    albumArtist: 'Forss',
    trackNumber: 1,
    year: 2003,
    genre: 'Electronic',
  },
  durationSec: 260,
  thumbnail: artwork,
  channel: 'Forss',
  playlist: null,
};
const preview =
  'SoundCloud offers only a 30-second preview of this track: hearing it whole needs SoundCloud Go+.';
const unreadable =
  'SoundCloud would not say what this track is: it may need Go+, be hidden, or be asked for too often.';
/** A set as the app lists one: two tracks that can be had, one it offers only a preview of, one it would not speak of. */
const set: ProbeResult = {
  kind: 'playlist',
  url: 'https://soundcloud.com/forss/sets/soulhack',
  title: 'Soulhack',
  count: 4,
  truncated: false,
  albumType: 'album',
  entries: [
    { url: 'https://soundcloud.com/forss/flickermood', title: 'Flickermood', channel: 'Forss', durationSec: 260, track: soundcloud.track, thumbnail: artwork },
    { url: 'https://soundcloud.com/forss/second', title: 'Second', channel: 'Forss', durationSec: 200, track: { ...meta, title: 'Second', artist: 'Forss' } },
    {
      url: 'https://soundcloud.com/forss/third',
      title: 'Third',
      channel: 'Forss',
      durationSec: 30,
      track: { ...meta, title: 'Third', artist: 'Forss' },
      unavailableReason: preview,
    },
    { url: '', title: '', channel: null, durationSec: null, track: null, unavailableReason: unreadable },
  ],
};

/**
 * The dialog as the render that opens it shows it: static markup is one
 * render alone, without anything an effect adds afterwards.
 */
const openedWith = (result: ProbeResult | null, reading = false) =>
  renderToStaticMarkup(
    createElement(AddDialog, { result, reading, onClose: () => undefined, onOpenSet: () => Promise.resolve() }),
  );

/** The dialog's buttons by what they say, and whether each can be pressed. */
const pressable = (html: string) =>
  Object.fromEntries(
    [...html.matchAll(/<button([^>]*)>([\s\S]*?)<\/button>/g)].map((button) => [
      (button[2] ?? '').replace(/<[^>]*>/g, '').trim(),
      !/\bdisabled=""?/.test(button[1] ?? ''),
    ]),
  );

/** The dialog's boxes and checkboxes in order, by whether each is held. */
const heldInputs = (html: string) =>
  [...html.matchAll(/<input([^>]*)>/g)].map((input) => /\bdisabled=""?/.test(input[1] ?? ''));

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

  it('offers to look a video up on MusicBrainz, and a list its album, where there are no tags of one track to fill', () => {
    expect(openedWith(video)).toContain('Look up on MusicBrainz');
    // Until a match is chosen, the video's thumbnail is what is shown.
    expect(openedWith(video)).not.toContain('Video thumbnail');
    expect(openedWith(video)).not.toContain('Look up the album on MusicBrainz');
    // A list has no one track's tags to fill, but a whole album's: the lookup goes by the album as the review names it.
    expect(openedWith(playlist)).not.toContain('Look up on MusicBrainz');
    expect(openedWith(album)).not.toContain('Look up on MusicBrainz');
    expect(pressable(openedWith(album))['Look up the album on MusicBrainz…']).toBe(true);
  });

  it('offers the way to a release the search does not find: by its link in the video form once asked for, and always under the album lookup', () => {
    const form = openedWith(video);
    expect(pressable(form)['Pick from a release…']).toBe(true);
    // The link is asked for once the way to it is chosen, and not before.
    expect(form).not.toContain('Or paste the release');
    // Under the album lookup, where a name many albums share is not found by its words alone.
    const review = openedWith(album);
    expect(review).toContain('Or paste the release');
    expect(pressable(review)['Use it']).toBe(false);
    expect(review).not.toContain('Pick from a release');
  });

  it('offers no album lookup until the list names an album', () => {
    // A playlist that is no album starts without one; typed, it can be looked up.
    expect(pressable(openedWith(playlist))['Look up the album on MusicBrainz…']).toBe(false);
  });

  it('shows a SoundCloud track’s artwork as its picture, named for what it is', () => {
    const html = openedWith(soundcloud);
    expect(html).toContain(`src="${artwork}" alt="Track artwork"`);
    // A video's thumbnail is decoration beside its title, as before.
    expect(openedWith({ ...video, thumbnail: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hq.jpg' })).toContain(
      'src="https://i.ytimg.com/vi/dQw4w9WgXcQ/hq.jpg" alt=""',
    );
  });

  it('lists the tracks of a set that cannot be had with the reason, and offers only the rest', () => {
    const html = openedWith(set);
    expect(html).toContain('Download album');
    expect(html).toContain('4 tracks, 2 of which cannot be downloaded, ready to check before anything is downloaded.');
    // Two rows to type in, numbered from one without a gap for the two in between.
    expect(html).toContain('aria-label="Title of track 1"');
    expect(html).toContain('aria-label="Title of track 2"');
    expect(html).not.toContain('aria-label="Title of track 3"');
    expect(html).not.toContain('aria-label="Title of track 4"');
    expect(html.match(/<span class="[^"]*">[12]<\/span>/g)).toHaveLength(2);
    expect(html).toContain(preview);
    // A track SoundCloud would not name is known by its place in the set.
    expect(html).toContain('Track 4');
    expect(html).toContain(unreadable);
    expect(html).toContain('Download all 2');
    expect(html).not.toContain('Just this');
  });

  it('numbers the tracks that can be had from one, wherever the others stand', () => {
    const entries = set.kind === 'playlist' ? set.entries : [];
    const later: ProbeResult = { ...set, kind: 'playlist', count: 4, entries: [entries[3]!, entries[2]!, entries[0]!, entries[1]!] };
    const html = openedWith(later);
    expect(html.match(/<span class="[^"]*">[12]<\/span>/g)).toHaveLength(2);
    expect(html).not.toMatch(/<span class="[^"]*">[34]<\/span>/);
    expect(html).toContain('Track 1');
    expect(html).toContain('Third');
  });

  it('offers nothing to download when no track of a set can be had', () => {
    const entries = set.kind === 'playlist' ? set.entries : [];
    const none: ProbeResult = { ...set, kind: 'playlist', count: 2, entries: [entries[2]!, entries[3]!] };
    const html = openedWith(none);
    expect(html).toContain('Download all 0');
    expect(html).toMatch(/<button[^>]*\bdisabled=""[^>]*>(?:(?!<\/button>)[\s\S])*Download all 0<\/button>/);
  });

  it('offers the SoundCloud set a track was opened from a click away, without reading it', () => {
    const html = openedWith({ ...soundcloud, setBeside: 'https://soundcloud.com/forss/sets/city-ports-ep' });
    // On the track, which is what was asked for. The set is named by its
    // address until it is read, and is not read with the track.
    expect(html).toContain('Download the whole set…');
    expect(html).toContain('From the set <span');
    expect(html).toContain('>city ports ep</span>');
    expect(html).toMatch(/<button[^>]*>(?:(?!<\/button>)[\s\S])*Download<\/button>/);
    expect(html).not.toContain('Just this');
    expect(html).not.toContain('Drag to put the tracks in order');
    // A track on its own names no set.
    expect(openedWith(soundcloud)).not.toContain('Download the whole set…');
    // A YouTube album beside a video is read with it, and offered as before.
    const beside = openedWith(album);
    expect(beside).toContain('Just this video');
    expect(beside).not.toContain('Download the whole set…');
  });

  it('waits for the set it was asked to read, holding everything but Cancel', () => {
    const fromSet: ProbeResult = { ...soundcloud, setBeside: 'https://soundcloud.com/forss/sets/city-ports-ep' };
    // A set is read track by track, which takes a while. Nothing can be typed
    // in or asked for meanwhile, and Download cannot send the one track from
    // under the set on its way. Cancel stays: it is the way out of the dialog.
    const waiting = openedWith(fromSet, true);
    expect(pressable(waiting)).toEqual({
      'Download the whole set…': false,
      'Look up on MusicBrainz…': false,
      'Pick from a release…': false,
      'Find…': false,
      Cancel: true,
      Download: false,
    });
    expect(heldInputs(waiting).every((held) => held)).toBe(true);
    expect(heldInputs(waiting)).toHaveLength(9);
    // With nothing on its way, the same form takes what it always took. Only
    // Find… waits, for the track to be called a cover of another.
    const idle = openedWith(fromSet);
    expect(pressable(idle)).toEqual({
      'Download the whole set…': true,
      'Look up on MusicBrainz…': true,
      'Pick from a release…': true,
      'Find…': false,
      Cancel: true,
      Download: true,
    });
    // Eight fields to type in, and the one that names the original artist,
    // which waits for the track to be called a cover as Find… does.
    expect(heldInputs(idle)).toEqual([false, false, false, false, false, false, false, false, true]);
  });

  it('skips unmatched tracks in a playlist review once a release was applied, keeps the toggle across remounts, and leaves skipped rows read-only and unnumbered', () => {
    const matchedTrack = {
      url: 'https://www.youtube.com/watch?v=video000000',
      title: 'Rick Astley - Never Gonna Give You Up (Official Video)',
      channel: 'Rick Astley',
      durationSec: 213,
      matched: true as const,
      track: { ...meta, title: 'Never Gonna Give You Up', artist: 'Rick Astley', trackNumber: 1 },
    };
    const unmatchedTrack = {
      url: 'https://www.youtube.com/watch?v=video100000',
      title: 'Bonus Interview',
      channel: 'Rick Astley',
      durationSec: 300,
      // Own trackNumber 7 and blank title/artist: must not show number, drag handle, or block downloading when skipped.
      track: { ...meta, title: '', artist: '', trackNumber: 7 },
    };
    const list = playlist.kind === 'playlist' ? playlist : null;
    const batch = { album: 'Whenever You Need Somebody', albumArtist: 'Rick Astley', year: 1987, genre: 'Pop', numbered: false };

    const renderReview = (
      release: { cover: null; matchedOnly: boolean; placed: { on: number; of: number } } | null,
      tracks = [matchedTrack, unmatchedTrack],
      reviewBatch = batch,
    ) =>
      renderToStaticMarkup(
        createElement(PlaylistReview, {
          playlist: list!,
          tracks,
          batch: reviewBatch,
          setTracks: () => undefined,
          setBatch: () => undefined,
          busy: false,
          setBusy: () => undefined,
          onClose: () => undefined,
          onJustThisVideo: null,
          activeUrls: new Set<string>(),
          library: null,
          release,
          setRelease: () => undefined,
        }),
      );

    // Before any release is chosen, no caption or skip checkbox is shown.
    const before = renderReview(null);
    expect(before).not.toContain('Skip the');
    expect(before).not.toContain('filled from the release');

    // After "Just this video" and back (fresh mount with release intact), the caption and checked skip toggle stay visible.
    const skipping = renderReview({ cover: null, matchedOnly: true, placed: { on: 1, of: 2 } });
    expect(skipping).toContain('1 of 2 tracks is filled from the release; the other will not be downloaded.');
    expect(skipping).toContain('Skip the 1 track not matched by MusicBrainz');
    expect(skipping).toMatch(/<input[^>]*type="checkbox"[^>]*checked=""/);
    // Skipped row: no drag handle on it (only 1 drag handle total), both inputs disabled, own number 7 hidden, no validation error, Download 1 enabled.
    expect(skipping.match(/aria-label="Drag to put the tracks in order"/g)).toHaveLength(1);
    expect(heldInputs(skipping).slice(-2)).toEqual([true, true]);
    expect(skipping).not.toContain('>7</span>');
    expect(skipping).toContain('Not matched by MusicBrainz — will not be downloaded.');
    expect(skipping).not.toContain('The track needs an artist.');
    expect(pressable(skipping)['Download 1']).toBe(true);

    // Skipping off: both drag handles present, blank bonus artist blocks downloading, caption says the other keeps what it had.
    const keeping = renderReview({ cover: null, matchedOnly: false, placed: { on: 1, of: 2 } });
    expect(keeping).toContain('1 of 2 tracks is filled from the release; the other keeps what it had.');
    expect(keeping.match(/aria-label="Drag to put the tracks in order"/g)).toHaveLength(2);
    expect(keeping).toContain('The track needs an artist.');
    expect(keeping).toContain('Download all 2');
    expect(keeping).not.toContain('Not matched by MusicBrainz — will not be downloaded.');
    expect(pressable(keeping)['Download all 2']).toBe(false);
  });

  it('shows the desktop album lookup skip checkbox only while unmatched entries remain, and disables it while busy', () => {
    const matched: PlaylistEntry = {
      url: 'https://www.youtube.com/watch?v=video000000',
      title: 'Never Gonna Give You Up',
      channel: 'Rick Astley',
      durationSec: 213,
      matched: true,
      track: { ...meta, trackNumber: 1 },
    };
    const unmatched: PlaylistEntry = {
      url: 'https://www.youtube.com/watch?v=video100000',
      title: 'Bonus Interview',
      channel: 'Rick Astley',
      durationSec: 300,
      track: meta,
    };
    const renderLookup = (entries: PlaylistEntry[], skipUnmatched: boolean, disabled: boolean) =>
      renderToStaticMarkup(
        createElement(AlbumLookup, {
          album: 'Whenever You Need Somebody',
          artist: '',
          entries,
          placed: { on: entries.filter((entry) => entry.matched).length, of: entries.length },
          onAlbum: () => ({ on: 1, of: entries.length }),
          skipUnmatched,
          onSkipUnmatched: () => undefined,
          disabled,
        }),
      );

    const partial = renderLookup([matched, unmatched], true, false);
    expect(partial).toContain('1 of 2 tracks is filled from the release; the other will not be downloaded.');
    expect(partial).toContain('Skip the 1 track not matched by MusicBrainz');
    // The album's own box, and under the button the way to a release the search does not find.
    expect(partial).toContain('Or paste the release');
    expect(heldInputs(partial)).toEqual([false, false]);

    const busy = renderLookup([matched, unmatched], true, true);
    expect(heldInputs(busy)).toEqual([true, true]);

    const allMatched = renderLookup([matched], true, false);
    expect(allMatched).toContain('Its one track is filled from the release.');
    expect(allMatched).not.toContain('Skip the');
  });
});
