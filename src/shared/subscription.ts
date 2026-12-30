// 直播订阅源导入 (user 2026-12-30 19:45): adding an .m3u or
// live .txt subscription file does NOT play the file itself --
// it creates a NEW playlist named after the file's original
// name (no extension), keeps the group information, shows the
// channel NAME (never the channel address) and clicking the
// name plays the address. Same-name list already present ->
// its contents are updated in place (re-importing a refreshed
// subscription must not pile up duplicate lists); the list id
// and position stay, other lists are untouched.
// A subscription URL (打开网址) is named after the URL file
// name, or the host name when the path has no usable name.
// Pure logic, unit-tested; the main process reads/fetches the
// bytes, this module decodes + parses.
import { displayName, extOf, isNetworkUrl } from './media';
import { newListId, type ChannelItem, type NamedPlaylist } from './playlists';

export interface SubscriptionImport {
  /** Playlist name: source file base name / URL file name / host. */
  name: string;
  items: ChannelItem[];
  /** Distinct non-empty groups, in first-seen order count. */
  groups: number;
  /** Non-empty lines that could not be parsed as a channel. */
  skipped: number;
  source: string;
}
/** Result of expanding opened/dropped/scanned paths: plain
 *  media paths to add/play, subscriptions to import as lists,
 *  and user-facing errors (e.g. a .txt that is not a live
 *  subscription) -- never a silent no-op. */
export interface ExpandResult {
  paths: string[];
  subscriptions: SubscriptionImport[];
  errors: string[];
}
export const EMPTY_EXPAND: ExpandResult = { paths: [], subscriptions: [], errors: [] };

export interface ParsedSubscription {
  channels: ChannelItem[];
  groups: number;
  skipped: number;
}

/** Decode subscription bytes: UTF-8 (with/without BOM) first,
 *  UTF-16 BOM honoured, GBK fallback -- Chinese channel names
 *  in GBK txt sources must not turn into mojibake. */
export function decodeSubscriptionText(bytes: Uint8Array): string {
  const b = bytes;
  if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe)
    return new TextDecoder('utf-16le').decode(b.subarray(2));
  if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff)
    return new TextDecoder('utf-16be').decode(b.subarray(2));
  const body = b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf
    ? b.subarray(3) : b;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    return new TextDecoder('gbk').decode(body);
  }
}

function fallbackName(address: string): string {
  const base = displayName(address);
  const ext = extOf(base);
  const stem = ext ? base.slice(0, -(ext.length + 1)) : base;
  return stem.trim() || base || address;
}

function finish(channels: ChannelItem[], skipped: number): ParsedSubscription {
  const groups = new Set(channels.map((c) => c.group).filter(Boolean));
  return { channels, groups: groups.size, skipped };
}

/**
 * Parse an .m3u live subscription: #EXTINF lines carry
 * group-title (分组) and tvg-name; the channel name is the
 * text after the comma, tvg-name is the fallback. #EXTGRP:
 * sets the group for following entries. Plain address lines
 * without EXTINF still become channels (name derived).
 * Same-name / same-address channels are ALL kept (多线路).
 * `resolve` maps a relative entry to an absolute path/URL.
 */
export function parseM3uSubscription(
  text: string,
  resolve: (entry: string) => string = (e) => e,
): ParsedSubscription {
  const channels: ChannelItem[] = [];
  let skipped = 0;
  let pending: { name: string; group: string } | null = null;
  let currentGroup = '';
  for (const raw of String(text || '').replace(/^﻿/, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (/^#EXTGRP:/i.test(line)) {
      currentGroup = line.slice(line.indexOf(':') + 1).trim();
      continue;
    }
    if (/^#EXTINF/i.test(line)) {
      if (pending) skipped++; // EXTINF with no address after it
      const attrs: Record<string, string> = {};
      for (const m of line.matchAll(/([A-Za-z][\w-]*)\s*=\s*"([^"]*)"/g))
        attrs[m[1].toLowerCase()] = m[2].trim();
      // Channel name: after the first comma outside quotes.
      let name = '';
      let inQuote = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') inQuote = !inQuote;
        else if (ch === ',' && !inQuote) { name = line.slice(i + 1).trim(); break; }
      }
      pending = {
        name: name || attrs['tvg-name'] || '',
        group: attrs['group-title'] || currentGroup,
      };
      continue;
    }
    if (line.startsWith('#')) continue;
    const address = resolve(line.split(/\s+/)[0]);
    if (!address) { skipped++; pending = null; continue; }
    const name = pending?.name || fallbackName(address);
    const group = pending?.group || currentGroup;
    channels.push(group ? { path: address, name, group } : { path: address, name });
    pending = null;
  }
  if (pending) skipped++;
  return finish(channels, skipped);
}

const URL_START = /(?:https?|rtsp|rtsps|rtmp|rtmps|ftp|udp|rtp|srt):\/\//i;

/**
 * Parse a TVBox-style live .txt subscription:
 *   分组名,#genre#
 *   频道名,http://…/live.m3u8
 * Also tolerated: no genre lines (频道名,地址), pure address
 * lines, 频道名$地址, and one channel with several addresses
 * separated by # (each becomes its own 多线路 entry, same
 * name/group). Lines that are neither genre nor channel are
 * counted as skipped, never silently swallowed.
 */
export function parseTxtSubscription(
  text: string,
  resolve: (entry: string) => string = (e) => e,
): ParsedSubscription {
  const channels: ChannelItem[] = [];
  let skipped = 0;
  let currentGroup = '';
  for (const raw of String(text || '').replace(/^﻿/, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const genre = /^(.+?)\s*,\s*#genre#\s*,?\s*$/i.exec(line)
      || /^(.+?)\s*#genre#\s*$/i.exec(line);
    if (genre) { currentGroup = genre[1].trim(); continue; }
    if (line.startsWith('#')) continue;
    const urlAt = line.search(URL_START);
    if (urlAt >= 0) {
      const name = line.slice(0, urlAt).replace(/[,，$]\s*$/, '').trim();
      const rest = line.slice(urlAt);
      // 多线路: addr1#addr2 -- split only where a new scheme
      // follows the #, so URL fragments stay intact.
      const addresses = rest.split(/#(?=[a-z][a-z0-9+.-]*:\/\/)/i)
        .map((a) => a.trim().split(/\s+/)[0]).filter(Boolean);
      if (!addresses.length) { skipped++; continue; }
      for (const a of addresses) {
        const address = resolve(a);
        const chName = name || fallbackName(address);
        channels.push(currentGroup
          ? { path: address, name: chName, group: currentGroup }
          : { path: address, name: chName });
      }
      continue;
    }
    // 频道名,本地路径 (no scheme): accept when the tail looks
    // like a path; anything else is not a channel line.
    const comma = line.indexOf(',');
    if (comma > 0) {
      const name = line.slice(0, comma).trim();
      const tail = line.slice(comma + 1).trim();
      if (name && tail && /[\\/]/.test(tail)) {
        const address = resolve(tail);
        channels.push(currentGroup
          ? { path: address, name, group: currentGroup }
          : { path: address, name });
        continue;
      }
    }
    skipped++;
  }
  return finish(channels, skipped);
}

/** Does this .txt look like a live subscription at all? Used
 *  for folder scans, where random .txt files must not turn
 *  into lists: require a #genre# line or at least one
 *  频道名,网络地址 line. */
export function looksLikeTxtSubscription(text: string): boolean {
  const body = String(text || '');
  if (/#genre#/i.test(body)) return true;
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    const at = line.search(URL_START);
    if (at > 0 && /[,，$]\s*$/.test(line.slice(0, at))) return true;
  }
  return false;
}

/**
 * Local .m3u8: a single HLS stream (master/variant playlist
 * with EXT-X-STREAM-INF / TARGETDURATION / MEDIA-SEQUENCE)
 * plays directly; a channel list (EXTINF entries with
 * group-title, or several EXTINF entries and no HLS segment
 * tags) is a subscription. A network .m3u8 URL is always a
 * channel address / stream, never fetched as a subscription.
 */
export function classifyM3u8(text: string): 'stream' | 'subscription' {
  const body = String(text || '');
  if (/group-title\s*=/i.test(body)) return 'subscription';
  const extinf = (body.match(/#EXTINF/gi) || []).length;
  const hlsTags = /#EXT-X-(STREAM-INF|TARGETDURATION|MEDIA-SEQUENCE|KEY|MAP|ENDLIST|PLAYLIST-TYPE)/i
    .test(body);
  if (extinf > 1 && !hlsTags) return 'subscription';
  return 'stream';
}

/** Parse by extension; content sniffing wins for txt-shaped
 *  bodies served from an .m3u link and vice versa. */
export function parseSubscription(
  text: string,
  ext: string,
  resolve: (entry: string) => string = (e) => e,
): ParsedSubscription {
  const e = String(ext || '').toLowerCase();
  if (e === 'txt' || /#genre#/i.test(text)) return parseTxtSubscription(text, resolve);
  return parseM3uSubscription(text, resolve);
}

/** Playlist name for a subscription source: file base name
 *  without extension (直播源.m3u -> 直播源); for a URL, the
 *  path file name without extension, else the host name. */
export function subscriptionNameForSource(source: string): string {
  const s = String(source || '').trim();
  if (isNetworkUrl(s)) {
    try {
      const u = new URL(s);
      const base = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '');
      const ext = extOf(base);
      const stem = ext ? base.slice(0, -(ext.length + 1)) : base;
      if (stem.trim()) return stem.trim();
      return u.hostname || '直播订阅';
    } catch { return '直播订阅'; }
  }
  const base = s.split(/[\\/]/).filter(Boolean).pop() || '';
  const ext = extOf(base);
  const stem = ext ? base.slice(0, -(ext.length + 1)) : base;
  return stem.trim() || '直播订阅';
}

/** Import into the named lists: a list with the same name is
 *  UPDATED in place (contents replaced, id/position kept);
 *  otherwise a new list is appended. Returns the list id to
 *  activate so the user lands on the imported channels. */
export function upsertSubscriptionList(
  lists: NamedPlaylist[],
  imp: SubscriptionImport,
): { playlists: NamedPlaylist[]; id: string; updated: boolean } {
  const existing = lists.find((l) => l.name === imp.name);
  if (existing) {
    return {
      playlists: lists.map((l) => (l.id === existing.id
        ? { ...l, items: imp.items } : l)),
      id: existing.id, updated: true,
    };
  }
  const id = newListId();
  return {
    playlists: [...lists, { id, name: imp.name, items: imp.items }],
    id, updated: false,
  };
}

/** Import feedback line: which list, how many groups/channels,
 *  how many invalid lines were skipped. */
export function subscriptionFeedback(imp: SubscriptionImport, updated: boolean): string {
  const parts = [
    updated ? `已更新列表「${imp.name}」` : `已新建列表「${imp.name}」`,
    imp.groups > 0 ? `${imp.groups} 个分组` : '',
    `${imp.items.length} 个频道`,
    imp.skipped > 0 ? `跳过 ${imp.skipped} 行无效内容` : '',
  ].filter(Boolean);
  return parts.join('，');
}

/** Is this URL a subscription link to import (not a stream)?
 *  .m3u/.txt yes; .m3u8 no -- that is a live stream address. */
export function isSubscriptionUrl(url: string): boolean {
  if (!isNetworkUrl(url)) return false;
  const ext = extOf(url);
  return ext === 'm3u' || ext === 'txt';
}
