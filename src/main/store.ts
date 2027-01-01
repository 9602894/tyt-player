import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { userDataDir } from './util/paths';
import type { HistoryItem } from '../shared/history';
import { sanitizeRemarks, type Remarks } from '../shared/remarks';
import { migratePlaylists, resolveActiveId, sanitizePlaylists, type NamedPlaylist, type PlaylistItem } from '../shared/playlists';
import { sanitizePlayMode, type PlayMode } from '../shared/playMode';

export interface Prefs { volume: number; muted: boolean; speed: number; aspect: number; subtitleOn: boolean; playlistOpen: boolean; playMode: PlayMode; autoplayLast: boolean }
export interface StoreData { history: HistoryItem[]; playlist: PlaylistItem[]; prefs: Prefs; remarks: Remarks;
  playlists: NamedPlaylist[]; activePlaylistId: string }
const DEFAULTS: StoreData = {
  history: [], playlist: [], remarks: {},
  playlists: [{ id: 'default', name: '默认列表', items: [] }], activePlaylistId: 'default',
  prefs: { volume: 0.8, muted: false, speed: 1, aspect: 0, subtitleOn: true, playlistOpen: true, playMode: 'order', autoplayLast: true },
};
let cache: StoreData | null = null;
function file(): string { return join(userDataDir(), 'player-data.json'); }
export function loadStore(): StoreData {
  if (cache) return cache;
  try {
    const raw = JSON.parse(readFileSync(file(), 'utf8')) as Partial<StoreData>;
    // 多播放列表 migration: legacy single playlist becomes
    // 默认列表, nothing lost; new shape wins when present.
    const migrated = migratePlaylists(raw.playlists, raw.playlist);
    const activePlaylistId = resolveActiveId(migrated.playlists, raw.activePlaylistId);
    cache = { history: Array.isArray(raw.history) ? raw.history : [],
      playlists: migrated.playlists, activePlaylistId,
      // Legacy mirror of the active list (downgrade safety).
      playlist: migrated.playlists.find((l) => l.id === activePlaylistId)?.items || [],
      // 备注 library: keyed by path/URL, independent of the
      // lists -- 清空/保活 patches never touch it (patch merge
      // below keeps it), uninstall keeps the whole data dir.
      remarks: sanitizeRemarks(raw.remarks),
      prefs: { ...DEFAULTS.prefs, ...(raw.prefs || {}),
        playMode: sanitizePlayMode(raw.prefs?.playMode),
        // 恢复上一次待播 defaults ON (user 2027-01-01 18:43;
        // key name kept from the autoplay era for compat);
        // only an explicit false turns it off.
        autoplayLast: raw.prefs?.autoplayLast !== false } };
  } catch { cache = structuredClone(DEFAULTS); }
  return cache;
}
export function saveStore(patch: Partial<StoreData>): StoreData {
  const cur = loadStore();
  const playlists = patch.playlists ? sanitizePlaylists(patch.playlists) : cur.playlists;
  const activePlaylistId = resolveActiveId(
    playlists.length ? playlists : cur.playlists,
    patch.activePlaylistId ?? cur.activePlaylistId);
  const finalLists = playlists.length ? playlists : cur.playlists;
  cache = { history: patch.history ?? cur.history,
    playlists: finalLists, activePlaylistId,
    playlist: finalLists.find((l) => l.id === activePlaylistId)?.items ?? cur.playlist,
    remarks: patch.remarks ? sanitizeRemarks(patch.remarks) : cur.remarks,
    prefs: patch.prefs ? { ...cur.prefs, ...patch.prefs } : cur.prefs };
  try {
    mkdirSync(dirname(file()), { recursive: true });
    const tmp = `${file()}.tmp`;
    writeFileSync(tmp, JSON.stringify(cache, null, 2), 'utf8');
    renameSync(tmp, file());
  } catch { /* data dir unwritable: keep in-memory */ }
  return cache;
}
export function storeExists(): boolean { return existsSync(file()); }
