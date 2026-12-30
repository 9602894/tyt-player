import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { userDataDir } from './util/paths';
import type { HistoryItem } from '../shared/history';

export interface Prefs { volume: number; muted: boolean; speed: number; aspect: number; subtitleOn: boolean; playlistOpen: boolean }
export interface StoreData { history: HistoryItem[]; playlist: string[]; prefs: Prefs }
const DEFAULTS: StoreData = {
  history: [], playlist: [],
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
      prefs: { ...DEFAULTS.prefs, ...(raw.prefs || {}) } };
  } catch { cache = structuredClone(DEFAULTS); }
  return cache;
}
export function saveStore(patch: Partial<StoreData>): StoreData {
  const cur = loadStore();
  cache = { history: patch.history ?? cur.history, playlist: patch.playlist ?? cur.playlist,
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
