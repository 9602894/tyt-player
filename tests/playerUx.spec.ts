import { describe, expect, it } from 'vitest';
import { restoreLastCandidate, fsBarSeekable, wheelVolume } from '../src/shared/playerUx';
import type { HistoryItem } from '../src/shared/history';

const item = (path: string): HistoryItem =>
  ({ path, name: path, position: 30, duration: 120, updatedAt: 1 });

describe('wheel volume （滚轮改音量）', () => {
  it('wheel up louder, wheel down quieter, 5% a notch', () => {
    expect(wheelVolume(0.8, -100)).toBe(0.85);
    expect(wheelVolume(0.8, 100)).toBe(0.75);
  });
  it('clamps to 0..1 and ignores zero delta', () => {
    expect(wheelVolume(0.98, -100)).toBe(1);
    expect(wheelVolume(0.02, 100)).toBe(0);
    expect(wheelVolume(0.8, 0)).toBe(0.8);
  });
});

describe('startup restore paused （恢复上一次待播）', () => {
  it('picks the most recent history entry when enabled', () => {
    expect(restoreLastCandidate([item('D:\\a.mp4'), item('D:\\b.mp4')], true, false)?.path)
      .toBe('D:\\a.mp4');
  });
  it('argv/open-paths win over restore', () => {
    expect(restoreLastCandidate([item('D:\\a.mp4')], true, true)).toBeNull();
  });
  it('setting off or empty history means no restore', () => {
    expect(restoreLastCandidate([item('D:\\a.mp4')], false, false)).toBeNull();
    expect(restoreLastCandidate([], true, false)).toBeNull();
    expect(restoreLastCandidate(undefined, true, false)).toBeNull();
  });
  it('channel (network) entries are candidates too', () => {
    expect(restoreLastCandidate([item('https://x/live.m3u8')], true, false)?.path)
      .toBe('https://x/live.m3u8');
  });
});

describe('fullscreen progress bar', () => {
  it('draggable only for seekable VOD with duration', () => {
    expect(fsBarSeekable(true, 120, false)).toBe(true);
    expect(fsBarSeekable(true, 0, true)).toBe(false);
    expect(fsBarSeekable(false, 120, false)).toBe(false);
    expect(fsBarSeekable(true, 120, true)).toBe(false);
  });
});
