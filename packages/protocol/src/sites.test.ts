import { describe, expect, it } from 'vitest';

import { SOUNDCLOUD_TOO_OLD, looksLikeLink, parseLink, setWord, siteOf, soundcloudAddress, tooOldFor } from './sites';

describe('siteOf', () => {
  it('knows YouTube through every host of its own', () => {
    for (const link of [
      'https://youtu.be/dQw4w9WgXcQ',
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      'https://music.youtube.com/',
      'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ',
      'HTTPS://M.YOUTUBE.COM/watch?v=dQw4w9WgXcQ',
    ]) {
      expect(siteOf(link), link).toBe('youtube');
    }
  });

  it('knows SoundCloud through every host of its own, short links included', () => {
    for (const link of [
      'https://soundcloud.com/forss/flickermood',
      'https://www.soundcloud.com/forss/sets/soulhack',
      'https://m.soundcloud.com/forss/flickermood',
      'https://on.soundcloud.com/qdzBWHKcafdYwHWW7',
    ]) {
      expect(siteOf(link), link).toBe('soundcloud');
    }
  });

  it('knows no other site, and no address', () => {
    for (const link of [
      'https://example.com/',
      'https://notsoundcloud.com/forss/flickermood',
      'https://soundcloud.com.example.org/forss/flickermood',
      'https://youtubee.com/watch?v=x',
      'file:///C:/Windows',
      'javascript:alert(1)',
      'not a link',
      '',
    ]) {
      expect(siteOf(link), link).toBeNull();
    }
  });
});

describe('soundcloudAddress', () => {
  it('spells a SoundCloud address one way, whatever was pasted', () => {
    for (const link of [
      'https://soundcloud.com/forss/city-ports',
      'https://www.soundcloud.com/forss/city-ports',
      'https://m.soundcloud.com/forss/city-ports/',
      'https://soundcloud.com/forss/city-ports/?in=forss/sets/soulhack&utm_source=clipboard#t=0:30',
    ]) {
      expect(soundcloudAddress(link), link).toBe('https://soundcloud.com/forss/city-ports');
    }
    // A private track keeps its token, and a set is spelled out the same.
    expect(soundcloudAddress('https://m.soundcloud.com/forss/flickermood/s-VnXgH')).toBe(
      'https://soundcloud.com/forss/flickermood/s-VnXgH',
    );
    expect(soundcloudAddress('https://www.soundcloud.com/forss/sets/soulhack')).toBe(
      'https://soundcloud.com/forss/sets/soulhack',
    );
  });

  it('has none for a short link, which only SoundCloud can spell out, nor for any other address', () => {
    expect(soundcloudAddress('https://on.soundcloud.com/qdzBWHKcafdYwHWW7')).toBeNull();
    expect(soundcloudAddress('https://youtu.be/dQw4w9WgXcQ')).toBeNull();
    expect(soundcloudAddress('https://example.com/forss')).toBeNull();
    expect(soundcloudAddress('not a link')).toBeNull();
  });
});

describe('links', () => {
  it('accepts bare http(s) addresses only', () => {
    expect(looksLikeLink(' https://youtu.be/x ')).toBe(true);
    expect(looksLikeLink('ftp://x')).toBe(false);
    expect(looksLikeLink('https://x y')).toBe(false);
    expect(looksLikeLink('rick astley')).toBe(false);
  });

  it('parses an http(s) address and nothing else', () => {
    expect(parseLink(' https://youtu.be/x ')?.hostname).toBe('youtu.be');
    expect(parseLink('ftp://x')).toBeNull();
    expect(parseLink('javascript:alert(1)')).toBeNull();
    expect(parseLink('')).toBeNull();
  });
});

describe('tooOldFor', () => {
  const soundcloud = ['https://soundcloud.com/forss/flickermood', 'https://on.soundcloud.com/qdzBWHKcafdYwHWW7', 'https://soundcloud.com/forss/sets/soulhack'];
  const youtube = ['https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'https://youtu.be/dQw4w9WgXcQ'];

  it('says of an app that named no sites, or not SoundCloud, that it is too old for a SoundCloud link', () => {
    // An app from before SoundCloud says nothing of the sites it knows.
    for (const sites of [undefined, [], ['youtube']]) {
      for (const link of soundcloud) {
        expect(tooOldFor(sites, link), link).toBe(SOUNDCLOUD_TOO_OLD);
      }
    }
  });

  it('says nothing of an app that knows SoundCloud', () => {
    for (const link of [...soundcloud, ...youtube, 'https://example.com/']) {
      expect(tooOldFor(['youtube', 'soundcloud'], link), link).toBeNull();
      // A site named after it is no reason to refuse.
      expect(tooOldFor(['youtube', 'soundcloud', 'bandcamp'], link), link).toBeNull();
    }
  });

  it('says nothing of a YouTube link, which every app knows', () => {
    for (const sites of [undefined, [], ['youtube']]) {
      for (const link of youtube) {
        expect(tooOldFor(sites, link), link).toBeNull();
      }
    }
  });
});

describe('setWord', () => {
  it('calls a set by the last word of its address, with its hyphens read as spaces', () => {
    expect(setWord('https://soundcloud.com/forss/sets/soulhack')).toBe('soulhack');
    expect(setWord('https://soundcloud.com/forss/sets/city-ports-ep/')).toBe('city ports ep');
    // Nothing to call it by.
    expect(setWord('https://soundcloud.com/')).toBe('the set');
    expect(setWord('')).toBe('the set');
  });
});
