import { describe, expect, it } from 'vitest';
import { displayName, extOf, isAudioPath, isHlsUrl, isMediaPath, isTsUrl, naturalCompare, nextIndex, prevIndex, sortPlaylist } from '../src/shared/media';

describe('media kinds', () => {
  it('recognizes video/audio formats', () => {
    for (const f of ['a.mp4','a.MKV','a.avi','a.mov','a.flv','a.ts','a.m2ts','a.wmv','a.rmvb','a.webm','a.mpg','a.m4v','a.3gp'])
      expect(isMediaPath(f), f).toBe(true);
    for (const f of ['a.mp3','a.flac','a.aac']) { expect(isMediaPath(f)).toBe(true); expect(isAudioPath(f)).toBe(true); }
    expect(isMediaPath('a.txt')).toBe(false);
    expect(extOf('http://x/v.mp4?token=1')).toBe('mp4');
    expect(isHlsUrl('https://x/live.m3u8?t=1')).toBe(true);
    expect(isTsUrl('https://x/a.ts')).toBe(true);
    expect(isTsUrl('D:\\video\\a.ts')).toBe(false); // local ts = direct, no relay
  });
  it('display name', () => {
    expect(displayName('D:\\剧\\第01集.mp4')).toBe('第01集.mp4');
    expect(displayName('https://x.com/a/b%20c.mp4?t=1')).toBe('b c.mp4');
  });
});
describe('playlist ordering', () => {
  it('natural sort ep2 < ep10, dedupe', () => {
    const list = sortPlaylist(['D:\\s\\ep10.mp4', 'D:\\s\\ep2.mp4', 'D:\\s\\ep1.mp4', 'D:\\s\\ep2.mp4']);
    expect(list.map(displayName)).toEqual(['ep1.mp4', 'ep2.mp4', 'ep10.mp4']);
    expect(naturalCompare('第2集.mp4', '第10集.mp4')).toBeLessThan(0);
  });
  it('next/prev bounds (auto-next stops at end)', () => {
    expect(nextIndex(0, 3)).toBe(1); expect(nextIndex(2, 3)).toBe(-1);
    expect(prevIndex(0)).toBe(-1); expect(prevIndex(2)).toBe(1);
  });
});
