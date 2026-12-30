// 多播放列表 (user 2026-12-30 18:51: 允许做多个列表，比如一个
// 视频有多个列表): several named lists, the same video may sit
// in many lists at once. Each list owns its items/order; removing
// from one never touches another. Remarks/history stay global.
// List names have no length limit (same rule as remarks); the UI
// ellipsizes visually and shows the full name on hover.
// Persisted in player-data.json (uninstall keeps data dir).
// Old single-list data (store.playlist) migrates to 默认列表.
// A playlist entry is either a plain path/URL string (video /
// audio files, as before) or a live channel object imported
// from an m3u/txt subscription (user 2026-12-30 19:45: 新建
// 列表、保留分组、显示频道名称不显示频道地址、点击频道名
// 播放频道地址). Channel objects keep name+group+address
// together so the same address may appear many times under
// different names/groups (多线路) without being merged away.
// Old stored data (all strings) loads unchanged.
export interface ChannelItem { path: string; name: string; group?: string }
export type PlaylistItem = string | ChannelItem;
export interface NamedPlaylist { id: string; name: string; items: PlaylistItem[] }

export function isChannelItem(item: PlaylistItem): item is ChannelItem {
  return !!item && typeof item === 'object';
}
export function itemPath(item: PlaylistItem): string {
  return typeof item === 'string' ? item : (item?.path || '');
}
export function itemChannelName(item: PlaylistItem): string {
  return isChannelItem(item) ? item.name : '';
}
export function itemGroup(item: PlaylistItem): string {
  return isChannelItem(item) ? (item.group || '') : '';
}
/** Identity for duplicate checks: channels are the same only
 *  when address + name + group all match (多线路保留). */
export function sameItem(a: PlaylistItem, b: PlaylistItem): boolean {
  if (isChannelItem(a) || isChannelItem(b)) {
    return isChannelItem(a) && isChannelItem(b) && a.path === b.path
      && a.name === b.name && (a.group || '') === (b.group || '');
  }
  return a === b;
}
export function sanitizeItem(raw: unknown): PlaylistItem | null {
  if (typeof raw === 'string') return raw ? raw : null;
  if (!raw || typeof raw !== 'object') return null;
  const e = raw as Partial<ChannelItem>;
  if (typeof e.path !== 'string' || !e.path) return null;
  const name = typeof e.name === 'string' ? e.name.trim() : '';
  const group = typeof e.group === 'string' ? e.group.trim() : '';
  if (!name && !group) return e.path;
  return group ? { path: e.path, name, group } : { path: e.path, name };
}
export function sanitizeItems(raw: unknown): PlaylistItem[] {
  if (!Array.isArray(raw)) return [];
  const out: PlaylistItem[] = [];
  for (const entry of raw) {
    const item = sanitizeItem(entry);
    if (item !== null) out.push(item);
  }
  return out;
}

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
      items: sanitizeItems(e.items),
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
  const items = sanitizeItems(legacyPlaylist);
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

export function setListItems(lists: NamedPlaylist[], id: string, items: PlaylistItem[]): NamedPlaylist[] {
  return lists.map((l) => (l.id === id ? { ...l, items } : l));
}

// Add one path to a list; duplicates in the SAME list are
// refused (already-there check for the ctx menu), other lists
// are untouched -- the same video in many lists is the point.
export function addToList(lists: NamedPlaylist[], id: string, item: PlaylistItem): NamedPlaylist[] {
  const path = itemPath(item);
  return lists.map((l) => {
    if (l.id !== id || !path) return l;
    // Plain path: refused if the address is already in the list
    // in any form. Channel: refused only on exact name+group+
    // address match, so 多线路 entries survive.
    const dup = isChannelItem(item)
      ? l.items.some((x) => sameItem(x, item))
      : l.items.some((x) => itemPath(x) === path);
    return dup ? l : { ...l, items: [...l.items, item] };
  });
}

export function listContains(lists: NamedPlaylist[], id: string, path: string): boolean {
  return !!lists.find((l) => l.id === id)?.items.some((x) => itemPath(x) === path);
}
export function listContainsItem(lists: NamedPlaylist[], id: string, item: PlaylistItem): boolean {
  const list = lists.find((l) => l.id === id);
  if (!list) return false;
  return isChannelItem(item)
    ? list.items.some((x) => sameItem(x, item))
    : list.items.some((x) => itemPath(x) === itemPath(item));
}

// Drag reorder inside one list (self-improvement 19:14): move
// the item at `from` to position `to`; order persists through
// the normal savePlaylists path. Out-of-range / no-op moves
// return the list unchanged.
export function moveItem<T>(items: T[], from: number, to: number): T[] {
  if (from === to || from < 0 || to < 0 ||
      from >= items.length || to >= items.length) return items;
  const next = [...items];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}
