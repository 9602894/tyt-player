// Play history + resume decisions (pure logic, unit-tested).
export interface HistoryItem {
  path: string; name: string; position: number; duration: number; updatedAt: number;
}
export const HISTORY_MAX = 100;

export function upsertHistory(list: HistoryItem[], item: HistoryItem): HistoryItem[] {
  const rest = list.filter((h) => h.path !== item.path);
  return [item, ...rest].slice(0, HISTORY_MAX);
}
export function removeHistory(list: HistoryItem[], path: string): HistoryItem[] {
  return list.filter((h) => h.path !== path);
}
/** Resume only when meaningfully into the file and not near the end. */
export function resumePosition(item: HistoryItem | undefined | null): number {
  if (!item) return 0;
  const { position, duration } = item;
  if (!(position > 10)) return 0;
  if (duration > 0 && position > duration - 15) return 0;
  return position;
}
export function progressRatio(item: HistoryItem): number {
  if (!(item.duration > 0)) return 0;
  return Math.max(0, Math.min(1, item.position / item.duration));
}
