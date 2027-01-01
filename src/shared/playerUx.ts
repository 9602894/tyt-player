// Small playback-UX decisions (pure logic, unit-tested):
// wheel volume, startup autoplay of the last video, and the
// fullscreen progress bar (user 2027-01-01: 全屏鼠标要显示、
// 滚轮改音量、打开自动播放上一次、全屏移动鼠标显示透明进度条).
import type { HistoryItem } from './history';

/** One wheel notch = 5% volume; deltaY<0 (wheel up) louder. */
export function wheelVolume(current: number, deltaY: number): number {
  if (!deltaY || !Number.isFinite(deltaY)) return current;
  const next = current + (deltaY < 0 ? 0.05 : -0.05);
  return Math.max(0, Math.min(1, Math.round(next * 100) / 100));
}

/**
 * Startup autoplay candidate: the most recent history entry,
 * only when the setting is on and no file was opened explicitly
 * (argv double-click / open-paths always win over autoplay).
 * File-existence is checked by the caller (async stat); a dead
 * entry must not block startup.
 */
export function autoplayCandidate(
  history: HistoryItem[] | undefined | null,
  enabled: boolean,
  hasOpenPaths: boolean,
): HistoryItem | null {
  if (!enabled || hasOpenPaths) return null;
  if (!Array.isArray(history)) return null;
  return history.find((h) => h && typeof h.path === 'string' && h.path) || null;
}

/** Fullscreen bar idle fade: mouse still this long -> bar and
 *  cursor fade together; any move brings both back. */
export const FS_BAR_IDLE_MS = 2800;

/** The fullscreen progress bar is draggable only for seekable
 *  VOD with a known duration; live channels show a 直播 marker
 *  instead of a fake draggable bar. */
export function fsBarSeekable(seekable: boolean, duration: number, live: boolean): boolean {
  return !!seekable && duration > 0 && !live;
}
