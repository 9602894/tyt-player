import { describe, expect, it } from 'vitest';
import { normalizeQuery, searchMedia } from '../src/shared/search';
import type { NamedPlaylist } from '../src/shared/playlists';
import type { HistoryItem } from '../src/shared/history';

const lists: NamedPlaylist[] = [
  { id: 'a', name: '默认列表', items: ['D:\\电影\\Avatar.2022.mkv', 'D:\\电影\\功夫熊猫.mp4'] },
  { id: 'b', name: '收藏', items: ['D:\\电影\\Avatar.2022.mkv', 'https://example.com/live/News.m3u8'] },
];
const history: HistoryItem[] = [
  { path: 'D:\\电影\\Avatar.2022.mkv', name: 'Avatar.2022.mkv', position: 10, duration: 100, updatedAt: 1 },
  { path: 'E:\\纪录片\\地球脉动.mkv', name: '地球脉动.mkv', position: 0, duration: 100, updatedAt: 2 },
];
const remarks = { 'D:\\电影\\功夫熊猫.mp4': '阿宝大电影', 'E:\\纪录片\\地球脉动.mkv': 'BBC 自然' };

describe('search 搜索', () => {
  it('empty / whitespace query finds nothing', () => {
    expect(searchMedia('', lists, history, remarks)).toEqual([]);
    expect(searchMedia('   ', lists, history, remarks)).toEqual([]);
    expect(normalizeQuery('  AbC ')).toBe('abc');
  });
  it('matches original name case-insensitively, dedupes across lists + history', () => {
    const hits = searchMedia('avatar', lists, history, remarks);
    expect(hits).toHaveLength(1);
    expect(hits[0].label).toBe('Avatar.2022.mkv');
    expect(hits[0].listNames).toEqual(['默认列表', '收藏']);
    expect(hits[0].inHistory).toBe(true);
  });
  it('matches remark name (中文子串) and shows remark as label', () => {
    const hits = searchMedia('阿宝', lists, history, remarks);
    expect(hits).toHaveLength(1);
    expect(hits[0].label).toBe('阿宝大电影');
    expect(hits[0].originalName).toBe('功夫熊猫.mp4');
    expect(hits[0].listNames).toEqual(['默认列表']);
    expect(hits[0].inHistory).toBe(false);
  });
  it('matches by path and by history-only entries', () => {
    const byPath = searchMedia('纪录片', lists, history, remarks);
    expect(byPath).toHaveLength(1);
    expect(byPath[0].label).toBe('BBC 自然');
    expect(byPath[0].listNames).toEqual([]);
    expect(byPath[0].inHistory).toBe(true);
    const url = searchMedia('NEWS', lists, history, remarks);
    expect(url).toHaveLength(1);
    expect(url[0].listNames).toEqual(['收藏']);
  });
  it('ranks remark match before name match before path match', () => {
    const ls: NamedPlaylist[] = [{ id: 'x', name: 'L', items: [
      'D:\\target\\other.mp4', 'D:\\v\\target-name.mp4', 'D:\\v\\plain.mp4'] }];
    const hits = searchMedia('target', ls, [], { 'D:\\v\\plain.mp4': 'my target remark' });
    expect(hits.map((h) => h.originalName)).toEqual(
      ['plain.mp4', 'target-name.mp4', 'other.mp4']);
  });
  it('no match -> empty (UI shows 没有找到); lists untouched', () => {
    const before = JSON.stringify(lists);
    expect(searchMedia('不存在的东西xyz', lists, history, remarks)).toEqual([]);
    expect(JSON.stringify(lists)).toBe(before);
  });
});
