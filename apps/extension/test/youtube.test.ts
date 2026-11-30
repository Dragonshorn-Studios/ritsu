import { describe, expect, it } from 'vitest';

import { classifyLink, looksLikeLink, pageKey, videoId } from '../src/shared/youtube';

describe('classifyLink', () => {
  it('recognises videos', () => {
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
      expect(classifyLink(link), link).toBe('video');
    }
  });

  it('recognises playlists', () => {
    expect(classifyLink('https://www.youtube.com/playlist?list=PLrAXtm')).toBe('playlist');
    expect(classifyLink('https://music.youtube.com/playlist?list=OLAK5uy_abc')).toBe('playlist');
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
});
