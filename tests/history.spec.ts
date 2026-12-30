import { describe, expect, it } from 'vitest';
import { progressRatio, removeHistory, resumePosition, upsertHistory, type HistoryItem } from '../src/shared/history';
const item = (path: string, position = 0, duration = 100): HistoryItem =>
  ({ path, name: path, position, duration, updatedAt: 1 });
describe('history', () => {
  it('upsert moves to front, dedupes, caps', () => {
    let list = [item('a'), item('b')];
    list = upsertHistory(list, item('b', 50));
    expect(list.map((h) => h.path)).toEqual(['b', 'a']);
    expect(list[0].position).toBe(50);
    for (let i = 0; i < 150; i++) list = upsertHistory(list, item(`f${i}`));
    expect(list.length).toBe(100);
  });
  it('remove + clear', () => {
    expect(removeHistory([item('a'), item('b')], 'a').map((h) => h.path)).toEqual(['b']);
  });
  it('resume only mid-file', () => {
    expect(resumePosition(item('a', 5))).toBe(0);
    expect(resumePosition(item('a', 50))).toBe(50);
    expect(resumePosition(item('a', 95))).toBe(0); // near end = finished
    expect(resumePosition(undefined)).toBe(0);
    expect(progressRatio(item('a', 25))).toBe(0.25);
    expect(progressRatio(item('a', 25, 0))).toBe(0);
  });
});
