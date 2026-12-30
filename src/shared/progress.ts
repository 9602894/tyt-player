// Progress-bar math: position always normalized to start at 0
// (winbox-pro4 lesson: absolute PTS epochs made the bar jump).
export function clampPos(position: number, duration: number): number {
  if (!Number.isFinite(position) || position < 0) return 0;
  if (duration > 0) return Math.min(position, duration);
  return position;
}
export function ratioOf(position: number, duration: number): number {
  if (!(duration > 0)) return 0;
  return Math.max(0, Math.min(1, clampPos(position, duration) / duration));
}
export function seekTarget(ratio: number, duration: number): number {
  if (!(duration > 0)) return 0;
  return Math.max(0, Math.min(1, ratio)) * duration;
}
/** Strip a PTS-epoch base: first observed pos far beyond duration
 *  means the source clock carries an absolute epoch. */
export function epochBase(firstPos: number, duration: number, expected: number): number {
  if (!(duration > 0) || !Number.isFinite(firstPos)) return 0;
  return firstPos > duration + 60 ? Math.max(0, firstPos - expected) : 0;
}
export function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const s = Math.floor(sec);
  const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60); const ss = s % 60;
  const mm = h > 0 ? String(m).padStart(2, '0') : String(m);
  return `${h > 0 ? `${h}:` : ''}${mm}:${String(ss).padStart(2, '0')}`;
}
export const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];
export const ASPECTS = [
  { mode: 0, label: '原始比例' }, { mode: 1, label: '铺满拉伸' },
  { mode: 2, label: '16:9' }, { mode: 3, label: '4:3' },
];
