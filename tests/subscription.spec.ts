import { describe, expect, it } from 'vitest';
import { classifyM3u8, decodeSubscriptionText, isSubscriptionUrl,
  looksLikeTxtSubscription, parseM3uSubscription, parseTxtSubscription,
  subscriptionFeedback, subscriptionNameForSource,
  upsertSubscriptionList } from '../src/shared/subscription';
import { itemChannelName, itemGroup, itemPath, sanitizePlaylists,
  type NamedPlaylist } from '../src/shared/playlists';
import { searchMedia } from '../src/shared/search';

const M3U = `#EXTM3U x-tvg-url="http://epg.example.com/guide.xml"
#EXTINF:-1 tvg-id="cctv1" tvg-name="CCTV-1综合" group-title="央视",CCTV-1 综合
http://live.example.com/cctv1.m3u8
#EXTINF:-1 group-title="央视",CCTV-2 财经
http://live.example.com/cctv2.m3u8
#EXTINF:-1 tvg-name="湖南卫视" group-title="卫视",
http://live.example.com/hunan.m3u8
#EXTINF:-1 group-title="卫视",湖南卫视
http://backup.example.com/hunan.m3u8
#EXTINF:-1,无分组频道
rtsp://live.example.com/nogroup
http://live.example.com/plain.m3u8
#EXTINF:-1 group-title="坏行",没有地址的频道
`;

describe('直播订阅源 m3u 解析', () => {
  it('分组/频道名/tvg-name 兜底/无分组/纯地址行', () => {
    const r = parseM3uSubscription(M3U);
    expect(r.channels).toHaveLength(6);
    expect(r.groups).toBe(2);
    expect(r.channels[0]).toEqual(
      { path: 'http://live.example.com/cctv1.m3u8', name: 'CCTV-1 综合', group: '央视' });
    // Empty name after comma -> tvg-name.
    expect(r.channels[2].name).toBe('湖南卫视');
    expect(r.channels[2].group).toBe('卫视');
    // No group-title -> no group field.
    expect(r.channels[4]).toEqual(
      { path: 'rtsp://live.example.com/nogroup', name: '无分组频道' });
    // Plain address line derives a name, never shows the URL.
    expect(r.channels[5].name).toBe('plain');
    expect(r.skipped).toBe(1); // trailing EXTINF without address
  });
  it('同名频道多线路保留，不去重合并', () => {
    const r = parseM3uSubscription(M3U);
    const hunan = r.channels.filter((c) => c.name === '湖南卫视');
    expect(hunan.map((c) => c.path)).toEqual(
      ['http://live.example.com/hunan.m3u8', 'http://backup.example.com/hunan.m3u8']);
  });
  it('#EXTGRP 分组 + 相对地址解析', () => {
    const r = parseM3uSubscription(
      '#EXTM3U\n#EXTGRP:地方台\n#EXTINF:-1,本地频道\nlive/local.m3u8\n',
      (e) => (e.startsWith('http') ? e : `D:\\源\\${e}`));
    expect(r.channels[0]).toEqual(
      { path: 'D:\\源\\live/local.m3u8', name: '本地频道', group: '地方台' });
  });
});

const TXT = `央视,#genre#
CCTV-1 综合,http://live.example.com/cctv1.m3u8
CCTV-2 财经,http://live.example.com/cctv2.m3u8#http://backup.example.com/cctv2.m3u8
卫视,#genre#
湖南卫视,http://live.example.com/hunan.m3u8
这行不是频道
http://live.example.com/plain.m3u8
`;

describe('直播订阅源 txt 解析', () => {
  it('genre 分组/多线路/纯地址/无效行计数', () => {
    const r = parseTxtSubscription(TXT);
    expect(r.groups).toBe(2);
    expect(r.channels.map((c) => c.name)).toEqual(
      ['CCTV-1 综合', 'CCTV-2 财经', 'CCTV-2 财经', '湖南卫视', 'plain']);
    expect(r.channels[1].group).toBe('央视');
    expect(r.channels[2].path).toBe('http://backup.example.com/cctv2.m3u8');
    expect(r.channels[3].group).toBe('卫视');
    expect(r.skipped).toBe(1);
  });
  it('无 genre 的 频道名,地址 也能解析', () => {
    const r = parseTxtSubscription('频道甲,http://a.example.com/1.m3u8\n频道乙$http://a.example.com/2.m3u8\n');
    expect(r.channels.map((c) => c.name)).toEqual(['频道甲', '频道乙']);
    expect(r.groups).toBe(0);
  });
  it('looksLikeTxtSubscription: 文件夹扫描不误收普通 txt', () => {
    expect(looksLikeTxtSubscription(TXT)).toBe(true);
    expect(looksLikeTxtSubscription('频道甲,http://a.example.com/1.m3u8')).toBe(true);
    expect(looksLikeTxtSubscription('这是一篇普通文本\n没有频道地址')).toBe(false);
    expect(looksLikeTxtSubscription('http://example.com/only-a-link')).toBe(false);
  });
  it('GBK 编码中文频道名不乱码', () => {
    // 央视,#genre#\nCCTV-1,http://a/1.m3u8 in GBK bytes.
    const gbk = new Uint8Array([
      0xd1, 0xeb, 0xca, 0xd3, 0x2c, 0x23, 0x67, 0x65, 0x6e, 0x72, 0x65, 0x23, 0x0a,
      ...new TextEncoder().encode('CCTV-1,http://a.example.com/1.m3u8\n')]);
    const text = decodeSubscriptionText(gbk);
    expect(text).toContain('央视');
    const r = parseTxtSubscription(text);
    expect(r.channels[0].group).toBe('央视');
    // UTF-8 with BOM still decodes as UTF-8.
    const utf8 = new Uint8Array([0xef, 0xbb, 0xbf,
      ...new TextEncoder().encode('卫视,#genre#\n')]);
    expect(decodeSubscriptionText(utf8)).toContain('卫视');
  });
});

describe('列表命名与同名更新', () => {
  it('文件名去扩展名；URL 取文件名或主机名', () => {
    expect(subscriptionNameForSource('D:\\下载\\我的直播源.m3u')).toBe('我的直播源');
    expect(subscriptionNameForSource('/home/u/live.txt')).toBe('live');
    expect(subscriptionNameForSource('https://example.com/sub/央视源.m3u?token=1')).toBe('央视源');
    expect(subscriptionNameForSource('https://example.com/')).toBe('example.com');
    expect(isSubscriptionUrl('https://example.com/a.m3u')).toBe(true);
    expect(isSubscriptionUrl('https://example.com/a.txt')).toBe(true);
    // .m3u8 is a live stream address, never a subscription.
    expect(isSubscriptionUrl('https://example.com/live.m3u8')).toBe(false);
  });
  it('同名列表更新内容不重复建，id 不变', () => {
    const lists: NamedPlaylist[] = [
      { id: 'default', name: '默认列表', items: ['a.mp4'] }];
    const imp = { name: '我的直播源', groups: 1, skipped: 0, source: 'x.m3u',
      items: [{ path: 'http://a/1.m3u8', name: '频道一', group: '央视' }] };
    const first = upsertSubscriptionList(lists, imp);
    expect(first.updated).toBe(false);
    expect(first.playlists).toHaveLength(2);
    expect(first.playlists[1].name).toBe('我的直播源');
    const second = upsertSubscriptionList(first.playlists, {
      ...imp, items: [{ path: 'http://a/2.m3u8', name: '频道二', group: '卫视' }] });
    expect(second.updated).toBe(true);
    expect(second.playlists).toHaveLength(2);
    expect(second.id).toBe(first.id);
    expect(second.playlists[1].items).toEqual(imp.items.map(
      () => ({ path: 'http://a/2.m3u8', name: '频道二', group: '卫视' })));
    expect(second.playlists[0].items).toEqual(['a.mp4']);
    expect(subscriptionFeedback({ ...imp, skipped: 2 }, true))
      .toContain('已更新列表「我的直播源」');
    expect(subscriptionFeedback({ ...imp, skipped: 2 }, true)).toContain('跳过 2 行');
  });
  it('频道条目持久化往返；旧字符串条目兼容', () => {
    const lists: NamedPlaylist[] = [{ id: 'x', name: '直播源', items: [
      'a.mp4', { path: 'http://a/1.m3u8', name: '频道一', group: '央视' }] }];
    const back = sanitizePlaylists(JSON.parse(JSON.stringify(lists)));
    expect(back).toEqual(lists);
    expect(itemPath(back[0].items[1])).toBe('http://a/1.m3u8');
    expect(itemChannelName(back[0].items[1])).toBe('频道一');
    expect(itemGroup(back[0].items[1])).toBe('央视');
  });
});

describe('m3u8 区分：单流直播 vs 频道清单', () => {
  it('HLS 单流（master/分片）直接播放', () => {
    expect(classifyM3u8('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nv.m3u8\n'))
      .toBe('stream');
    expect(classifyM3u8('#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\nseg1.ts\n'))
      .toBe('stream');
    expect(classifyM3u8('#EXTM3U\n#EXTINF:6,\nseg1.ts\n')).toBe('stream');
  });
  it('带 group-title 或多 EXTINF 频道清单按订阅导入', () => {
    expect(classifyM3u8(M3U)).toBe('subscription');
    expect(classifyM3u8(
      '#EXTM3U\n#EXTINF:-1,频道一\nhttp://a/1.m3u8\n#EXTINF:-1,频道二\nhttp://a/2.m3u8\n'))
      .toBe('subscription');
  });
});

describe('搜索频道', () => {
  it('按频道名/分组搜到，标明列表与分组，不露地址为名称', () => {
    const lists: NamedPlaylist[] = [{ id: 'x', name: '我的直播源', items: [
      { path: 'http://live.example.com/cctv1.m3u8', name: 'CCTV-1 综合', group: '央视' },
      { path: 'http://live.example.com/hunan.m3u8', name: '湖南卫视', group: '卫视' }] }];
    const byName = searchMedia('湖南', lists, [], {});
    expect(byName).toHaveLength(1);
    expect(byName[0].label).toBe('湖南卫视');
    expect(byName[0].isChannel).toBe(true);
    expect(byName[0].group).toBe('卫视');
    expect(byName[0].listNames).toEqual(['我的直播源']);
    const byGroup = searchMedia('央视', lists, [], {});
    expect(byGroup.map((h) => h.label)).toEqual(['CCTV-1 综合']);
    // Remark overrides the channel name in search too.
    const remarked = searchMedia('新闻', lists, [],
      { 'http://live.example.com/cctv1.m3u8': '新闻频道' });
    expect(remarked[0].label).toBe('新闻频道');
    expect(remarked[0].originalName).toBe('CCTV-1 综合');
  });
});
