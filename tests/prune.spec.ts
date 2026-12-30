import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isDeadPath, pruneDeadHistory, pruneDeadPaths, pruneFeedback } from '../src/shared/prune';
import type { HistoryItem } from '../src/shared/history';

const alive = (p: string) => p.startsWith('D:\\ok\\');
const item = (path: string): HistoryItem =>
  ({ path, name: path, position: 10, duration: 100, updatedAt: 1 });

describe('保活 prune dead entries', () => {
  it('removes deleted/moved local files, keeps existing', () => {
    const r = pruneDeadPaths(
      ['D:\\ok\\a.mp4', 'D:\\gone\\b.mp4', 'E:\\moved\\c.mkv', 'D:\\ok\\d.flac'], alive);
    expect(r.kept).toEqual(['D:\\ok\\a.mp4', 'D:\\ok\\d.flac']);
    expect(r.removed).toEqual(['D:\\gone\\b.mp4', 'E:\\moved\\c.mkv']);
  });
  it('network URLs always kept, never probed', () => {
    const urls = ['https://x.example/v.mp4', 'http://x.example/live.m3u8',
      'rtsp://cam.example/stream', 'rtmp://x.example/live'];
    const r = pruneDeadPaths(urls, () => false);
    expect(r.kept).toEqual(urls);
    expect(r.removed).toEqual([]);
  });
  it('empty entry is dead; directory counts dead via checker', () => {
    // Main-process checker stats and requires isFile(), so a
    // path that now points at a directory reports not-alive.
    expect(isDeadPath('', alive)).toBe(true);
    expect(isDeadPath('D:\\ok\\a.mp4', alive)).toBe(false);
    expect(isDeadPath('D:\\ok', (p) => p === 'D:\\ok\\a.mp4')).toBe(true);
  });
  it('history prune keeps order and resume data of survivors', () => {
    const r = pruneDeadHistory(
      [item('D:\\gone\\x.mp4'), item('D:\\ok\\y.mp4'), item('https://x.example/z.mp4')], alive);
    expect(r.kept.map((h) => h.path)).toEqual(['D:\\ok\\y.mp4', 'https://x.example/z.mp4']);
    expect(r.kept[0].position).toBe(10);
    expect(r.removed.map((h) => h.path)).toEqual(['D:\\gone\\x.mp4']);
  });
  it('currently-playing dead entry is removed from lists (playback untouched by design)', () => {
    const current = 'D:\\gone\\playing.mp4';
    const pl = pruneDeadPaths([current, 'D:\\ok\\next.mp4'], alive);
    const hi = pruneDeadHistory([item(current)], alive);
    expect(pl.kept).toEqual(['D:\\ok\\next.mp4']);
    expect(hi.kept).toEqual([]);
    // Renderer guards history re-adding it while it still plays.
    const app = readFileSync(new URL('../src/renderer/App.tsx', import.meta.url), 'utf8');
    expect(app).toContain('prunedPlaying');
    expect(app).toContain('path === prunedPlaying.current');
  });
  it('empty lists: no-op, feedback says nothing dead', () => {
    expect(pruneDeadPaths([], alive)).toEqual({ kept: [], removed: [] });
    expect(pruneDeadHistory([], alive)).toEqual({ kept: [], removed: [] });
    expect(pruneFeedback(0, 0)).toContain('没有失效条目');
    expect(pruneFeedback(2, 1)).toContain('播放列表删了 2 条');
    expect(pruneFeedback(2, 1)).toContain('历史删了 1 条');
    expect(pruneFeedback(0, 3)).toContain('历史删了 3 条');
  });
});
