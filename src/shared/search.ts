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
import { itemChannelName, itemGroup, itemPath, type NamedPlaylist, type PlaylistItem } from './playlists';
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
  /** Live channel group （分组）, '' for plain files. */
  group: string;
  /** True for subscription channels: UI shows name+group,
   *  never the channel address. */
  isChannel: boolean;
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
  const consider = (item: PlaylistItem, listName: string | null,
    historyName = '') => {
    const path = itemPath(item);
    if (!path) return;
    const channelName = itemChannelName(item) || historyName;
    const group = itemGroup(item);
    // Channels dedupe by name+group+address (多线路 entries
    // with the same address but different names stay separate
    // results); plain files dedupe by path as before.
    const key = channelName ? `${path}\n${channelName}` : path;
    let hit = byPath.get(key);
    if (!hit) {
      const remark = remarkOf(remarks, path);
      const originalName = channelName || displayName(path);
      const inRemark = remark.toLowerCase().includes(q);
      const inName = originalName.toLowerCase().includes(q);
      const inGroup = group.toLowerCase().includes(q);
      const inPath = path.toLowerCase().includes(q);
      if (!inRemark && !inName && !inGroup && !inPath) return;
      hit = {
        path, remark, originalName,
        label: remark || originalName,
        listNames: [], inHistory: false,
        group, isChannel: !!channelName,
        score: inRemark ? 0 : inName ? 1 : 2,
        seq: seq++,
      };
      byPath.set(key, hit);
    }
    if (listName) {
      if (!hit.listNames.includes(listName)) hit.listNames.push(listName);
    } else {
      hit.inHistory = true;
    }
  };
  for (const list of playlists || []) {
    for (const item of list.items || []) consider(item, list.name);
  }
  for (const h of history || []) {
    // History of a played channel carries the channel name;
    // a plain file's history name is just its file name.
    const channelName = h.name && h.name !== displayName(h.path) ? h.name : '';
    consider(channelName ? { path: h.path, name: channelName } : h.path,
      null, channelName);
  }
  return [...byPath.values()]
    .sort((a, b) => a.score - b.score || a.seq - b.seq)
    .map(({ score: _score, seq: _seq, ...hit }) => hit);
}
