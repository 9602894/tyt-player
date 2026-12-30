// 搜索 (user 2026-12-30 19:14: 在最上面一行，搜索过后可以
// 找到有这个元素的视频): search every named playlist plus
// history/最近播放 by remark name, original file name and full
// path/URL. Case-insensitive substring match (中文子串天然
// 适用). Dedup rule: ONE result per video (path), listing every
// list it belongs to plus a 历史 flag -- the same video in many
// lists must not flood the results with duplicates. Ranking:
// remark match first, then original-name match, then path-only
// match; ties keep first-seen order (lists in order, then
// history). Searching never mutates any list.
import { displayName } from './media';
import { remarkOf, type Remarks } from './remarks';
import type { NamedPlaylist } from './playlists';
import type { HistoryItem } from './history';

export interface SearchHit {
  path: string;
  /** Display name: remark if present, else original name. */
  label: string;
  originalName: string;
  remark: string;
  /** Names of every playlist containing this video. */
  listNames: string[];
  /** Also present in history/最近播放. */
  inHistory: boolean;
}

export function normalizeQuery(query: unknown): string {
  return typeof query === 'string' ? query.trim().toLowerCase() : '';
}

export function searchMedia(
  query: string,
  playlists: NamedPlaylist[],
  history: HistoryItem[],
  remarks: Remarks | null | undefined,
): SearchHit[] {
  const q = normalizeQuery(query);
  if (!q) return [];
  const byPath = new Map<string, SearchHit & { score: number; seq: number }>();
  let seq = 0;
  const consider = (path: string, listName: string | null) => {
    if (!path) return;
    let hit = byPath.get(path);
    if (!hit) {
      const remark = remarkOf(remarks, path);
      const originalName = displayName(path);
      const inRemark = remark.toLowerCase().includes(q);
      const inName = originalName.toLowerCase().includes(q);
      const inPath = path.toLowerCase().includes(q);
      if (!inRemark && !inName && !inPath) return;
      hit = {
        path, remark, originalName,
        label: remark || originalName,
        listNames: [], inHistory: false,
        score: inRemark ? 0 : inName ? 1 : 2,
        seq: seq++,
      };
      byPath.set(path, hit);
    }
    if (listName) {
      if (!hit.listNames.includes(listName)) hit.listNames.push(listName);
    } else {
      hit.inHistory = true;
    }
  };
  for (const list of playlists || []) {
    for (const path of list.items || []) consider(path, list.name);
  }
  for (const h of history || []) consider(h.path, null);
  return [...byPath.values()]
    .sort((a, b) => a.score - b.score || a.seq - b.seq)
    .map(({ score: _score, seq: _seq, ...hit }) => hit);
}
