import { describe, expect, it } from 'vitest';

import { LINK_MATCH_PATTERNS, classifyLink, isShortLink, looksLikeLink, pageKey, videoId } from '../src/shared/links';

describe('classifyLink', () => {
  it('recognises YouTube videos', () => {
    for (const link of [
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      'https://youtu.be/dQw4w9WgXcQ?t=43',
      'https://m.youtube.com/watch?v=dQw4w9WgXcQ',
      'https://music.youtube.com/watch?v=dQw4w9WgXcQ&list=RDAMVMx',
      'https://www.youtube.com/shorts/dQw4w9WgXcQ',
      'https://www.youtube.com/embed/dQw4w9WgXcQ',
      'https://www.youtube.com/live/dQw4w9WgXcQ',
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL123&index=2',
      '  https://youtu.be/dQw4w9WgXcQ  ',
    ]) {
      expect(classifyLink(link), link).toBe('track');
    }
  });

  it('recognises SoundCloud tracks, private ones, and the short links that may lead to one', () => {
    for (const link of [
      'https://soundcloud.com/forss/flickermood',
      'https://www.soundcloud.com/forss/flickermood',
      'https://m.soundcloud.com/forss/city-ports?in=forss/sets/soulhack',
      // A private track, by its secret link.
      'https://soundcloud.com/forss/flickermood/s-VnXgH',
      // A short link leads to a track or to a set; only the app's lookup tells.
      'https://on.soundcloud.com/qdzBWHKcafdYwHWW7',
    ]) {
      expect(classifyLink(link), link).toBe('track');
    }
  });

  it('recognises YouTube playlists and SoundCloud sets', () => {
    expect(classifyLink('https://www.youtube.com/playlist?list=PLrAXtm')).toBe('playlist');
    expect(classifyLink('https://music.youtube.com/playlist?list=OLAK5uy_abc')).toBe('playlist');
    for (const link of [
      'https://soundcloud.com/forss/sets/soulhack',
      'https://m.soundcloud.com/forss/sets/soulhack/',
      'https://soundcloud.com/forss/sets/soulhack/s-VnXgH',
      'https://soundcloud.com/discover/sets/charts-top:all-music:de',
    ]) {
      expect(classifyLink(link), link).toBe('playlist');
    }
  });

  it('refuses everything else', () => {
    for (const link of [
      'https://www.youtube.com/',
      'https://www.youtube.com/@rickastley',
      'https://youtu.be/',
      'https://example.com/watch?v=dQw4w9WgXcQ',
      'https://youtubee.com/watch?v=x',
      'https://notyoutube.com/watch?v=x',
      'file:///C:/Windows',
      'javascript:alert(1)',
      'not a link',
      '',
    ]) {
      expect(classifyLink(link), link).toBe('other');
    }
  });

  it('refuses a SoundCloud profile, its lists, a track’s own pages, a station and the site’s own pages', () => {
    // A profile's lists are left out on purpose: the app would read them as a playlist of a user's tracks.
    for (const link of [
      'https://soundcloud.com/',
      'https://soundcloud.com/forss',
      'https://soundcloud.com/forss/tracks',
      'https://soundcloud.com/forss/albums',
      'https://soundcloud.com/forss/sets',
      'https://soundcloud.com/forss/reposts',
      'https://soundcloud.com/forss/likes',
      'https://soundcloud.com/forss/spotlight',
      'https://soundcloud.com/forss/comments',
      'https://soundcloud.com/forss/city-ports/sets',
      'https://soundcloud.com/forss/city-ports/albums',
      'https://soundcloud.com/forss/city-ports/recommended',
      'https://soundcloud.com/forss/tracks/city-ports',
      'https://soundcloud.com/stations/track/forss/city-ports',
      'https://soundcloud.com/stream',
      'https://soundcloud.com/search?q=forss',
      // Nothing SoundCloud puts in an address.
      'https://soundcloud.com/f%C3%B6rss/city-ports',
      'https://soundcloud.com/forss/city%20ports',
      'https://on.soundcloud.com/',
      'https://soundcloud.com.example.org/forss/flickermood',
      'https://notsoundcloud.com/forss/flickermood',
    ]) {
      expect(classifyLink(link), link).toBe('other');
    }
  });
});

describe('isShortLink', () => {
  it('knows a short link by its host, with something after its name', () => {
    for (const link of [
      'https://on.soundcloud.com/qdzBWHKcafdYwHWW7',
      'https://ON.soundcloud.com/qdzBWHKcafdYwHWW7/',
      'https://on.soundcloud.com/qdzBWHKcafdYwHWW7?ref=share',
    ]) {
      expect(isShortLink(link), link).toBe(true);
    }
    // The host alone is no link to anything, and the same path on the main
    // site and on another one is no short link.
    for (const link of [
      'https://on.soundcloud.com',
      'https://on.soundcloud.com/',
      'https://soundcloud.com/qdzBWHKcafdYwHWW7',
      'https://youtu.be/qdzBWHKcafdYwHWW7',
      'not a link',
    ]) {
      expect(isShortLink(link), link).toBe(false);
    }
  });
});

describe('looksLikeLink', () => {
  it('accepts bare http(s) addresses only', () => {
    expect(looksLikeLink(' https://youtu.be/x ')).toBe(true);
    expect(looksLikeLink('ftp://x')).toBe(false);
    expect(looksLikeLink('https://x y')).toBe(false);
    expect(looksLikeLink('rick astley')).toBe(false);
  });
});

describe('videoId', () => {
  it('finds the id through every spelling of a video link', () => {
    for (const link of [
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=43s&list=PL123',
      'https://youtu.be/dQw4w9WgXcQ?t=43',
      'https://m.youtube.com/watch?v=dQw4w9WgXcQ',
      'https://www.youtube.com/shorts/dQw4w9WgXcQ',
      'https://www.youtube.com/embed/dQw4w9WgXcQ',
      'https://www.youtube.com/live/dQw4w9WgXcQ',
      '  https://youtu.be/dQw4w9WgXcQ/  ',
    ]) {
      expect(videoId(link), link).toBe('dQw4w9WgXcQ');
    }
  });

  it('finds none where there is none', () => {
    for (const link of [
      'https://www.youtube.com/',
      'https://www.youtube.com/playlist?list=PL123',
      'https://youtu.be/',
      'https://youtu.be/a/b',
      'https://www.youtube.com/watch?list=PL123',
      'https://example.com/watch?v=dQw4w9WgXcQ',
      // A SoundCloud track has a number there, which is no id of YouTube's.
      'https://soundcloud.com/watch?v=dQw4w9WgXcQ',
      'https://soundcloud.com/forss/flickermood',
      'not a link',
    ]) {
      expect(videoId(link), link).toBeNull();
    }
  });
});

describe('pageKey', () => {
  it('names a video by its id, whatever else the link carries', () => {
    const expected = 'video:dQw4w9WgXcQ';
    expect(pageKey('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10s')).toBe(expected);
    expect(pageKey('https://youtu.be/dQw4w9WgXcQ')).toBe(expected);
  });

  it('keeps a video with a playlist beside it apart from the video alone', () => {
    // The app reads the playlist too, so the answer is another one; the kept
    // answer for the video alone must not hide the album, nor the other way round.
    expect(pageKey('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=OLAK5uy_abc')).toBe(
      'video:dQw4w9WgXcQ+list:OLAK5uy_abc',
    );
    expect(pageKey('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=OLAK5uy_def')).toBe(
      'video:dQw4w9WgXcQ+list:OLAK5uy_def',
    );
  });

  it('names a playlist by its list, and anything else by its address', () => {
    expect(pageKey('https://www.youtube.com/playlist?list=PL123')).toBe('playlist:PL123');
    expect(pageKey('https://example.com/watch?v=1')).toBe('link:https://example.com/watch?v=1');
  });

  it('keeps a playlist a playlist when its link also names a video', () => {
    // The app is asked for the playlist, so the playlist's answer is what is kept.
    expect(pageKey('https://www.youtube.com/playlist?list=PL123&v=dQw4w9WgXcQ')).toBe('playlist:PL123');
  });

  it('names a SoundCloud track by its one address, so that the same track is one page however its link was spelled', () => {
    const expected = 'link:https://soundcloud.com/forss/city-ports';
    for (const link of [
      'https://soundcloud.com/forss/city-ports',
      'https://m.soundcloud.com/forss/city-ports/',
      'https://www.soundcloud.com/forss/city-ports?utm_source=clipboard#t=0:30',
    ]) {
      expect(pageKey(link), link).toBe(expected);
    }
    // A private track keeps its token.
    expect(pageKey('https://m.soundcloud.com/forss/flickermood/s-VnXgH')).toBe('link:https://soundcloud.com/forss/flickermood/s-VnXgH');
  });

  it('keeps a SoundCloud track opened from a set apart from the track alone, and the set by its own address', () => {
    // The app reads the set too, as it reads a YouTube playlist named beside a video.
    expect(pageKey('https://soundcloud.com/forss/city-ports?in=forss%2Fsets%2Fsoulhack')).toBe(
      'link:https://soundcloud.com/forss/city-ports+set:forss/sets/soulhack',
    );
    expect(pageKey('https://m.soundcloud.com/forss/city-ports/?in=forss/sets/soulhack')).toBe(
      'link:https://soundcloud.com/forss/city-ports+set:forss/sets/soulhack',
    );
    // A list that is no set names nothing beside the track.
    expect(pageKey('https://soundcloud.com/forss/city-ports?in=forss%2Flikes')).toBe('link:https://soundcloud.com/forss/city-ports');
    expect(pageKey('https://soundcloud.com/forss/city-ports?in=')).toBe('link:https://soundcloud.com/forss/city-ports');
    // Nor a set with no title, or one that is not an address word.
    expect(pageKey('https://soundcloud.com/forss/city-ports?in=forss%2Fsets%2F')).toBe('link:https://soundcloud.com/forss/city-ports');
    expect(pageKey('https://soundcloud.com/forss/city-ports?in=forss/sets/soul%20hack')).toBe('link:https://soundcloud.com/forss/city-ports');
    expect(pageKey('https://www.soundcloud.com/forss/sets/soulhack/')).toBe('link:https://soundcloud.com/forss/sets/soulhack');
  });

  it('keeps a short link as it is, until the app has said where it leads', () => {
    expect(pageKey('https://on.soundcloud.com/qdzBWHKcafdYwHWW7')).toBe('link:https://on.soundcloud.com/qdzBWHKcafdYwHWW7');
  });
});

describe('LINK_MATCH_PATTERNS', () => {
  it('offers the context menu on the links of both sites, and nowhere else', () => {
    // The same addresses the extension is allowed to read, as the manifest says.
    expect(LINK_MATCH_PATTERNS).toEqual(['*://*.youtube.com/*', '*://youtu.be/*', '*://*.soundcloud.com/*']);
  });
});
