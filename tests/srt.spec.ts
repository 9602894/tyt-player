import { describe, expect, it } from 'vitest';
import { cueAt, parseSrt, subtitleCandidates } from '../src/shared/srt';
const SRT = `1
00:00:01,000 --> 00:00:03,500
你好，<b>世界</b>

2
00:00:04.000 --> 00:00:06.000
第二行
换行

bad block without timing

3
01:02:03,250 --> 01:02:05,000
一小时后
`;
describe('srt', () => {
  it('parses cues, strips tags', () => {
    const cues = parseSrt(SRT);
    expect(cues.length).toBe(3);
    expect(cues[0]).toEqual({ start: 1, end: 3.5, text: '你好，世界' });
    expect(cues[1].text).toBe('第二行\n换行');
    expect(cues[2].start).toBeCloseTo(3723.25);
  });
  it('cueAt lookup', () => {
    const cues = parseSrt(SRT);
    expect(cueAt(cues, 0.5)).toBe('');
    expect(cueAt(cues, 2)).toBe('你好，世界');
    expect(cueAt(cues, 3.8)).toBe('');
    expect(cueAt(cues, 5)).toBe('第二行\n换行');
  });
  it('same-name candidates', () => {
    expect(subtitleCandidates('D:\\v\\movie.mp4')[0]).toBe('D:\\v\\movie.srt');
  });
});
