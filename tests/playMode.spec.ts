import { describe, expect, it } from 'vitest';
import { cyclePlayMode, manualNext, nextOnEnded, sanitizePlayMode } from '../src/shared/playMode';
import { moveItem } from '../src/shared/playlists';

describe('play mode 播放模式', () => {
  it('order stops at the end; loop-all wraps; loop-one repeats', () => {
    expect(nextOnEnded('order', 0, 3)).toBe(1);
    expect(nextOnEnded('order', 2, 3)).toBe(-1);
    expect(nextOnEnded('loop-all', 2, 3)).toBe(0);
    expect(nextOnEnded('loop-one', 2, 3)).toBe(2);
    expect(nextOnEnded('loop-one', 0, 1)).toBe(0);
    expect(nextOnEnded('order', 0, 0)).toBe(-1);
  });
  it('shuffle never repeats the current item', () => {
    for (const r of [0, 0.24, 0.5, 0.74, 0.99]) {
      expect(nextOnEnded('shuffle', 1, 4, () => r)).not.toBe(1);
      expect(manualNext('shuffle', 1, 4, () => r)).not.toBe(1);
    }
    expect(nextOnEnded('shuffle', 0, 1, () => 0.5)).toBe(0);
  });
  it('manual next: loop-one still moves on, order stops at end', () => {
    expect(manualNext('loop-one', 0, 3)).toBe(1);
    expect(manualNext('loop-one', 2, 3)).toBe(-1);
    expect(manualNext('order', 2, 3)).toBe(-1);
    expect(manualNext('loop-all', 2, 3)).toBe(0);
  });
  it('cycle + sanitize (prefs memory)', () => {
    expect(cyclePlayMode('order')).toBe('loop-all');
    expect(cyclePlayMode('shuffle')).toBe('order');
    expect(sanitizePlayMode('shuffle')).toBe('shuffle');
    expect(sanitizePlayMode('bogus')).toBe('order');
    expect(sanitizePlayMode(undefined)).toBe('order');
  });
});

describe('playlist drag reorder 拖拽排序', () => {
  it('moves within the list, order preserved otherwise', () => {
    expect(moveItem(['a', 'b', 'c', 'd'], 0, 2)).toEqual(['b', 'c', 'a', 'd']);
    expect(moveItem(['a', 'b', 'c', 'd'], 3, 1)).toEqual(['a', 'd', 'b', 'c']);
  });
  it('no-op / out-of-range returns the same list', () => {
    const list = ['a', 'b'];
    expect(moveItem(list, 1, 1)).toBe(list);
    expect(moveItem(list, -1, 0)).toBe(list);
    expect(moveItem(list, 0, 5)).toBe(list);
  });
});
