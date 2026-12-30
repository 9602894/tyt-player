import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { userDataDir } from './util/paths';
import type { HistoryItem } from '../shared/history';
import { sanitizeRemarks, type Remarks } from '../shared/remarks';

export interface Prefs { volume: number; muted: boolean; speed: number; aspect: number; subtitleOn: boolean; playlistOpen: boolean }
export interface StoreData { history: HistoryItem[]; playlist: string[]; prefs: Prefs; remarks: Remarks }
const DEFAULTS: StoreData = {
  history: [], playlist: [], remarks: {},
  prefs: { volume: 0.8, muted: false, speed: 1, aspect: 0, subtitleOn: true, playlistOpen: true },
};
let cache: StoreData | null = null;
function file(): string { return join(userDataDir(), 'player-data.json'); }
export function loadStore(): StoreData {
  if (cache) return cache;
  try {
    const raw = JSON.parse(readFileSync(file(), 'utf8')) as Partial<StoreData>;
    cache = { history: Array.isArray(raw.history) ? raw.history : [],
      playlist: Array.isArray(raw.playlist) ? raw.playlist.filter((x) => typeof x === 'string') : [],
      // 备注 library: keyed by path/URL, independent of the
      // lists -- 清空/保活 patches never touch it (patch merge
      // below keeps it), uninstall keeps the whole data dir.
      remarks: sanitizeRemarks(raw.remarks),
      prefs: { ...DEFAULTS.prefs, ...(raw.prefs || {}) } };
  } catch { cache = structuredClone(DEFAULTS); }
  return cache;
}
export function saveStore(patch: Partial<StoreData>): StoreData {
  const cur = loadStore();
  cache = { history: patch.history ?? cur.history, playlist: patch.playlist ?? cur.playlist,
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
