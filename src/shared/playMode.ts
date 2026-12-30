// 播放模式 (self-improvement, user 2026-12-30 19:14 你也可以
// 自己完善他的功能): 顺序 / 列表循环 / 单曲循环 / 随机.
// Auto-advance on ended follows the mode; the manual 下一集
// button follows it too except 单曲循环 (manual next still
// moves on -- the user pressed it on purpose). 随机 never
// repeats the just-finished item when the list has >1 entry.
// Mode is remembered in prefs.
export type PlayMode = 'order' | 'loop-all' | 'loop-one' | 'shuffle';

export const PLAY_MODES: PlayMode[] = ['order', 'loop-all', 'loop-one', 'shuffle'];

export const PLAY_MODE_LABEL: Record<PlayMode, string> = {
  order: '顺序播放',
  'loop-all': '列表循环',
  'loop-one': '单曲循环',
  shuffle: '随机播放',
};

export function sanitizePlayMode(raw: unknown): PlayMode {
  return PLAY_MODES.includes(raw as PlayMode) ? (raw as PlayMode) : 'order';
}

export function cyclePlayMode(mode: PlayMode): PlayMode {
  const i = PLAY_MODES.indexOf(mode);
  return PLAY_MODES[(i + 1) % PLAY_MODES.length];
}

function shuffleIndex(current: number, length: number, rand: () => number): number {
  if (length <= 0) return -1;
  if (length === 1) return 0;
  // Pick from the length-1 slots that are not current, so the
  // same video never plays twice in a row in shuffle mode.
  let n = Math.floor(rand() * (length - 1));
  if (n >= current) n += 1;
  return Math.min(n, length - 1);
}

/** Index to play when the current item ends; -1 = stop. */
export function nextOnEnded(
  mode: PlayMode, current: number, length: number,
  rand: () => number = Math.random,
): number {
  if (length <= 0) return -1;
  if (current < 0) return mode === 'shuffle' ? shuffleIndex(-1, length, rand) : 0;
  switch (mode) {
    case 'loop-one': return current;
    case 'loop-all': return (current + 1) % length;
    case 'shuffle': return shuffleIndex(current, length, rand);
    default: return current + 1 < length ? current + 1 : -1;
  }
}

/** Manual 下一集 button. */
export function manualNext(
  mode: PlayMode, current: number, length: number,
  rand: () => number = Math.random,
): number {
  if (length <= 0) return -1;
  if (mode === 'shuffle') return shuffleIndex(current, length, rand);
  if (mode === 'loop-all') return current < 0 ? 0 : (current + 1) % length;
  // order + loop-one: sequential, stop at the end.
  return current + 1 < length ? current + 1 : -1;
}
