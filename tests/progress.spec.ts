import { describe, expect, it } from 'vitest';
import { clampPos, epochBase, formatTime, ratioOf, seekTarget } from '../src/shared/progress';
import { hlsSeekSeq, hlsStartSeq, parseHlsWindow } from '../src/main/player/liveSeek';
import { PartScheduler, hlsDeliveryAction, hlsPrefetchAhead } from '../src/main/player/relaySchedule';

describe('progress from zero', () => {
  it('clamps and ratios', () => {
    expect(clampPos(-5, 100)).toBe(0);
    expect(clampPos(150, 100)).toBe(100);
    expect(ratioOf(25, 100)).toBe(0.25);
    expect(seekTarget(0.5, 100)).toBe(50);
    expect(formatTime(0)).toBe('0:00');
    expect(formatTime(65)).toBe('1:05');
    expect(formatTime(3723)).toBe('1:02:03');
  });
  it('epoch base stripped only when far beyond duration', () => {
    expect(epochBase(30, 100, 0)).toBe(0);
    expect(epochBase(1700000000, 100, 0)).toBe(1700000000);
  });
});
describe('hls window (website VOD starts at 0, live at edge)', () => {
  const vod = '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:6,\na.ts\n#EXTINF:6,\nb.ts\n#EXT-X-ENDLIST\n';
  const live = '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:100\n' + Array.from({ length: 10 }, (_, i) => `#EXTINF:6,\ns${i}.ts`).join('\n') + '\n';
  it('ENDLIST starts segment 0', () => {
    const win = parseHlsWindow(vod, 'https://x/v.m3u8')!;
    expect(hlsStartSeq(win)).toBe(0);
    expect(win.seekable).toBe(true);
    expect(hlsSeekSeq(win, 7).seq).toBe(1);
  });
  it('live joins near edge', () => {
    const win = parseHlsWindow(live, 'https://x/l.m3u8')!;
    expect(hlsStartSeq(win)).toBeGreaterThan(100);
  });
});
describe('relay scheduler head priority', () => {
  it('head segment parts run before queued prefetch', async () => {
    const sched = new PartScheduler(1);
    const order: string[] = [];
    const run = (seq: number, part: number) => new Promise<void>((resolve) => {
      sched.acquire(seq, part, () => { order.push(`${seq}.${part}`); sched.release(); resolve(); });
    });
    // Hold the single slot so the rest really queue, then release:
    // queued head parts (5.1) must preempt prefetch (6.0, 7.0).
    let releaseFirst!: () => void;
    const first = new Promise<void>((resolve) => {
      sched.acquire(5, 0, () => { order.push('5.0'); releaseFirst = () => { sched.release(); resolve(); }; });
    });
    const pending = [run(7, 0), run(6, 0), run(5, 1)];
    releaseFirst();
    await Promise.all([first, ...pending]);
    expect(order[0]).toBe('5.0');
    expect(order.indexOf('5.1')).toBeLessThan(order.indexOf('7.0'));
  });
  it('delivery/prefetch decisions', () => {
    expect(hlsDeliveryAction(3, new Map([[3, {}]]))).toBe('deliver');
    expect(hlsDeliveryAction(3, new Map())).toBe('fetch-playlist');
    expect(hlsPrefetchAhead(0)).toBeGreaterThan(hlsPrefetchAhead(64 * 1024 * 1024));
  });
});
