import { describe, expect, it } from 'vitest';

import { classifyLink, looksLikeLink } from '../src/shared/youtube';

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
