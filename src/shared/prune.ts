// 「保活」: prune dead entries from playlist/history -- local
// files that were deleted or moved (path no longer exists, or
// now points at a directory) are removed; network URLs are
// always kept (no network probing). Pure logic: the main
// process supplies the existence check (async stat), the
// renderer only sends the lists and applies the result.
import { isNetworkUrl } from './media';
import type { HistoryItem } from './history';

/** A path is dead when it is local and the checker says the
 *  file is gone / not a regular file. Network entries and
 *  empty strings: network kept, empty counts as dead. */
export function isDeadPath(path: string, alive: (p: string) => boolean): boolean {
  const s = String(path || '').trim();
  if (!s) return true;
  if (isNetworkUrl(s)) return false;
  return !alive(s);
}

export function pruneDeadPaths(
  list: string[], alive: (p: string) => boolean,
): { kept: string[]; removed: string[] } {
  const kept: string[] = []; const removed: string[] = [];
  for (const p of list) (isDeadPath(p, alive) ? removed : kept).push(p);
  return { kept, removed };
}

export function pruneDeadHistory(
  list: HistoryItem[], alive: (p: string) => boolean,
): { kept: HistoryItem[]; removed: HistoryItem[] } {
  const kept: HistoryItem[] = []; const removed: HistoryItem[] = [];
  for (const h of list) (isDeadPath(h.path, alive) ? removed : kept).push(h);
  return { kept, removed };
}

/** Feedback line shown after clicking 保活. */
export function pruneFeedback(removedPlaylist: number, removedHistory: number): string {
  const total = removedPlaylist + removedHistory;
  if (total === 0) return '保活完成：没有失效条目';
  const parts: string[] = [];
  if (removedPlaylist > 0) parts.push(`播放列表删了 ${removedPlaylist} 条`);
  if (removedHistory > 0) parts.push(`历史删了 ${removedHistory} 条`);
  return `保活完成：${parts.join('，')}（文件已删除或移动）`;
}
