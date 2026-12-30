// 多播放列表 (user 2026-12-30 18:51: 允许做多个列表，比如一个
// 视频有多个列表): several named lists, the same video may sit
// in many lists at once. Each list owns its items/order; removing
// from one never touches another. Remarks/history stay global.
// List names have no length limit (same rule as remarks); the UI
// ellipsizes visually and shows the full name on hover.
// Persisted in player-data.json (uninstall keeps data dir).
// Old single-list data (store.playlist) migrates to 默认列表.
export interface NamedPlaylist { id: string; name: string; items: string[] }

export function newListId(now = Date.now()): string {
  return `list-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function sanitizePlaylists(raw: unknown): NamedPlaylist[] {
  if (!Array.isArray(raw)) return [];
  const out: NamedPlaylist[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as Partial<NamedPlaylist>;
    const id = typeof e.id === 'string' && e.id ? e.id : newListId();
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name: typeof e.name === 'string' && e.name.trim() ? e.name : '未命名列表',
      items: Array.isArray(e.items) ? e.items.filter((x): x is string => typeof x === 'string') : [],
    });
  }
  return out;
}

// Migration: prefer the new shape; fall back to the legacy
// single playlist as 默认列表; always at least one list.
export function migratePlaylists(rawLists: unknown, legacyPlaylist: unknown):
  { playlists: NamedPlaylist[]; activeId: string } {
  const lists = sanitizePlaylists(rawLists);
  if (lists.length) return { playlists: lists, activeId: lists[0].id };
  const items = Array.isArray(legacyPlaylist)
    ? legacyPlaylist.filter((x): x is string => typeof x === 'string') : [];
  const def: NamedPlaylist = { id: 'default', name: '默认列表', items };
  return { playlists: [def], activeId: def.id };
}

export function resolveActiveId(lists: NamedPlaylist[], activeId: unknown): string {
  if (typeof activeId === 'string' && lists.some((l) => l.id === activeId)) return activeId;
  return lists[0]?.id || 'default';
}

export function createList(lists: NamedPlaylist[], name: string): NamedPlaylist[] {
  const clean = name.trim() || `列表 ${lists.length + 1}`;
  return [...lists, { id: newListId(), name: clean, items: [] }];
}

export function renameList(lists: NamedPlaylist[], id: string, name: string): NamedPlaylist[] {
  const clean = name.trim();
  if (!clean) return lists;
  return lists.map((l) => (l.id === id ? { ...l, name: clean } : l));
}

// Deleting a list never deletes files/remarks; at least one
// list always remains. Returns the list to activate afterwards.
export function deleteList(lists: NamedPlaylist[], id: string, activeId: string):
  { playlists: NamedPlaylist[]; activeId: string } {
  if (lists.length <= 1) return { playlists: lists, activeId };
  const next = lists.filter((l) => l.id !== id);
  return { playlists: next,
    activeId: next.some((l) => l.id === activeId) ? activeId : next[0].id };
}

export function setListItems(lists: NamedPlaylist[], id: string, items: string[]): NamedPlaylist[] {
  return lists.map((l) => (l.id === id ? { ...l, items } : l));
}

// Add one path to a list; duplicates in the SAME list are
// refused (already-there check for the ctx menu), other lists
// are untouched -- the same video in many lists is the point.
export function addToList(lists: NamedPlaylist[], id: string, path: string): NamedPlaylist[] {
  return lists.map((l) => (l.id === id && path && !l.items.includes(path)
    ? { ...l, items: [...l.items, path] } : l));
}

export function listContains(lists: NamedPlaylist[], id: string, path: string): boolean {
  return !!lists.find((l) => l.id === id)?.items.includes(path);
}

// Drag reorder inside one list (self-improvement 19:14): move
// the item at `from` to position `to`; order persists through
// the normal savePlaylists path. Out-of-range / no-op moves
// return the list unchanged.
export function moveItem(items: string[], from: number, to: number): string[] {
  if (from === to || from < 0 || to < 0 ||
      from >= items.length || to >= items.length) return items;
  const next = [...items];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}
