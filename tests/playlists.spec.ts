import { describe, expect, it } from 'vitest';
import { addToList, createList, deleteList, listContains, migratePlaylists,
  renameList, resolveActiveId, sanitizePlaylists, setListItems } from '../src/shared/playlists';

describe('multi playlists', () => {
  it('migrates legacy single playlist to 默认列表, keeps items', () => {
    const m = migratePlaylists(undefined, ['a.mp4', 'b.mkv']);
    expect(m.playlists).toHaveLength(1);
    expect(m.playlists[0].name).toBe('默认列表');
    expect(m.playlists[0].items).toEqual(['a.mp4', 'b.mkv']);
    expect(m.activeId).toBe(m.playlists[0].id);
    expect(migratePlaylists(null, null).playlists[0].items).toEqual([]);
  });
  it('new shape wins over legacy; sanitize drops junk', () => {
    const m = migratePlaylists(
      [{ id: 'x', name: '电影', items: ['a.mp4', 3] }, { id: 'x', name: 'dup', items: [] }, 'junk'],
      ['old.mp4']);
    expect(m.playlists).toHaveLength(1);
    expect(m.playlists[0].items).toEqual(['a.mp4']);
    expect(sanitizePlaylists('nope')).toEqual([]);
  });
  it('same video in many lists; duplicate in same list refused', () => {
    let lists = migratePlaylists(undefined, ['a.mp4']).playlists;
    lists = createList(lists, '收藏');
    const fav = lists[1].id;
    lists = addToList(lists, fav, 'a.mp4');
    lists = addToList(lists, fav, 'a.mp4');
    expect(listContains(lists, lists[0].id, 'a.mp4')).toBe(true);
    expect(lists[1].items).toEqual(['a.mp4']);
  });
  it('removing from one list does not affect others', () => {
    let lists = migratePlaylists(undefined, ['a.mp4', 'b.mp4']).playlists;
    lists = createList(lists, '收藏');
    lists = addToList(lists, lists[1].id, 'a.mp4');
    lists = setListItems(lists, lists[0].id, ['b.mp4']);
    expect(lists[0].items).toEqual(['b.mp4']);
    expect(lists[1].items).toEqual(['a.mp4']);
  });
  it('create/rename/delete; last list cannot be deleted; long names kept', () => {
    let lists = migratePlaylists(undefined, []).playlists;
    expect(deleteList(lists, lists[0].id, lists[0].id).playlists).toHaveLength(1);
    const long = '长'.repeat(500);
    lists = createList(lists, long);
    expect(lists[1].name).toBe(long);
    lists = renameList(lists, lists[1].id, '新名字');
    expect(lists[1].name).toBe('新名字');
    expect(renameList(lists, lists[1].id, '  ')).toBe(lists);
    const del = deleteList(lists, lists[1].id, lists[1].id);
    expect(del.playlists).toHaveLength(1);
    expect(del.activeId).toBe(del.playlists[0].id);
  });
  it('persistence round-trip + active resolution', () => {
    let lists = migratePlaylists(undefined, ['a.mp4']).playlists;
    lists = createList(lists, '剧集');
    lists = addToList(lists, lists[1].id, 'a.mp4');
    const back = sanitizePlaylists(JSON.parse(JSON.stringify(lists)));
    expect(back).toEqual(lists);
    expect(resolveActiveId(back, lists[1].id)).toBe(lists[1].id);
    expect(resolveActiveId(back, 'gone')).toBe(back[0].id);
  });
});
