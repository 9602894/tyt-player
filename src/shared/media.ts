// Media kinds + playlist ordering (pure logic, unit-tested).
//
// SINGLE SOURCE OF TRUTH for supported formats (user 2026-12-30:
// "支持的格式不止这些。要全部视频。音频格式"). Every entry point
// uses these lists: open-file dialog filters, folder scan, drag &
// drop, playlist add, file associations (package.json, asserted
// equal in tests), history/resume (no extension filter), README
// and the about page. The lists are as exhaustive as libavformat
// demuxers allow -- common + obscure containers/codecs. Anything
// NOT in the list is still attempted when the user explicitly
// opens/drops/passes it (see shouldAttemptPath): libav probes the
// content, so a misnamed or extension-less file plays if it can,
// and fails with a clear error if it cannot. Folder scans only
// collect listed media so junk files never flood the playlist.
//
// Honest limits: .cue is an index, not media (excluded; the audio
// file it points at plays). MIDI (.mid/.midi/.kar) needs a synth,
// libav has no MIDI decoder -- listed so it is recognized and
// attempted, but playback will error clearly; not file-associated.
export const VIDEO_EXTS = [
  // mainstream containers
  'mp4', 'm4v', 'm4p', 'mov', 'qt', 'avi', 'mkv', 'mk3d', 'webm',
  'flv', 'f4v', 'f4p', 'ts', 'm2ts', 'mts', 'm2t', 'tp', 'trp',
  'vob', 'vro', 'evob', 'evo', 'mpg', 'mpeg', 'mpe', 'm1v', 'm2v',
  'mpv', '3gp', '3g2', '3gpp', '3gp2', 'rm', 'rmvb', 'wmv',
  'asf', 'divx', 'gvi', 'vp6', 'ogv', 'ogm', 'ogx', 'mxf', 'gxf',
  'nut', 'ivf', 'obu', 'amv', 'mtv', 'roq', 'bik', 'bik2', 'smk',
  'nsv', 'pva', 'm3u8', 'swf', 'dvr-ms', 'wtv', 'tod', 'mod',
  'rec', 'm2p', 'pes', 'mj2', 'psp', 'avs', 'cavs', 'dv', 'dif',
  'fli', 'flc', 'cel', 'gif', 'apng', 'mng', 'ssif', 'bdav',
  // raw video elementary streams (libav raw demuxers)
  'h261', 'h263', 'h264', '264', 'hevc', 'h265', '265', 'avc',
  'vc1', 'rcv', 'mjpg', 'yuv',
  // game / legacy formats with libav demuxers
  'bfi', 'c93', 'cpk', 'dsicin', 'dxa', 'ea', 'idcin', 'ipmovie',
  'lvf', 'mve', 'rl2', 'siff', 'smjpeg', 'sol', 'thp', 'tiertex',
  'txd', 'vmd', 'vqa', 'wc3', 'wsvqa', 'xmv', 'yop',
];
export const AUDIO_EXTS = [
  // mainstream
  'mp3', 'mp2', 'mp1', 'mpa', 'mpga', 'wav', 'wave', 'bwf', 'rf64',
  'w64', 'flac', 'ape', 'apl', 'mac', 'aac', 'adts', 'm4a', 'm4b',
  'm4r', 'alac', 'ogg', 'oga', 'opus', 'spx', 'wma', 'aiff', 'aif',
  'aifc', 'au', 'snd', 'ra', 'amr', 'awb', 'dts', 'dtshd', 'ac3',
  'eac3', 'ec3', 'mka', 'tta', 'wv', 'shn', 'dsf', 'dff', 'caf',
  'voc', 'vox', 'mid', 'midi', 'kar', 'rmi',
  // obscure / legacy with libav demuxers
  'aa', 'aax', 'act', 'aea', 'at3', 'oma', 'omg', 'atrac', 'dss',
  'dvf', 'gsm', 'g722', 'g726', 'ilbc', 'latm', 'loas', 'mlp',
  'thd', 'mmf', 'mpc', 'mpp', 'mp+', 'qcp', 'sbc', 'sox', 'vqf',
  'xa', 'wsaud', 'xvag', 'dfpwm', 'rso', 'svag', 'pcm', 'f4a',
  'f4b', '3ga',
];
// Playlist / metafile formats: parsed to their entries (local) or
// first entry (network) instead of being fed to libav as media.
// .m3u8 is HLS video (above), not a plain playlist.
export const PLAYLIST_EXTS = ['m3u', 'pls', 'asx', 'wvx', 'wmx', 'ram', 'strm', 'xspf'];
// Subtitles are NOT media; kept separate so they never enter the
// playlist (only .srt is parsed today, see shared/srt.ts).
export const SUBTITLE_EXTS = ['srt', 'ass', 'ssa', 'vtt', 'sub', 'sbv', 'smi', 'sami', 'ttml', 'dfxp'];

const uniq = (xs: string[]) => [...new Set(xs)];
export const MEDIA_EXTS = uniq([...VIDEO_EXTS, ...AUDIO_EXTS, ...PLAYLIST_EXTS]);
// File associations: all media except formats libav cannot decode
// (MIDI needs a synth) -- double-clicking those must not land in
// an error box. Asserted equal to package.json in tests.
export const ASSOCIATED_EXTS = MEDIA_EXTS.filter((e) => !['mid', 'midi', 'kar', 'rmi', 'mp+'].includes(e));

export function extOf(pathOrUrl: string): string {
  const clean = String(pathOrUrl || '').split(/[?#]/)[0];
  const m = /\.([a-z0-9][a-z0-9+-]*)$/i.exec(clean.trim());
  return m ? m[1].toLowerCase() : '';
}
export function isMediaPath(p: string): boolean { return MEDIA_EXTS.includes(extOf(p)); }
export function isVideoPath(p: string): boolean { return VIDEO_EXTS.includes(extOf(p)); }
export function isAudioPath(p: string): boolean { return AUDIO_EXTS.includes(extOf(p)); }
export function isPlaylistPath(p: string): boolean { return PLAYLIST_EXTS.includes(extOf(p)); }
export function isSubtitlePath(p: string): boolean { return SUBTITLE_EXTS.includes(extOf(p)); }
export function isHttpUrl(p: string): boolean { return /^https?:\/\//i.test(String(p || '').trim()); }
export function isNetworkUrl(p: string): boolean {
  return /^(https?|rtsp|rtsps|rtmp|rtmps|ftp|udp|rtp|srt):\/\//i.test(String(p || '').trim());
}
export function isHlsUrl(p: string): boolean { return isHttpUrl(p) && extOf(p) === 'm3u8'; }
export function isTsUrl(p: string): boolean {
  return isHttpUrl(p) && ['ts', 'm2ts', 'mts', 'm2t', 'tp', 'trp'].includes(extOf(p));
}
/**
 * Explicitly opened/dropped/passed path: attempt playback even
 * when the extension is unknown or missing (libav probes the
 * content). Subtitles are the only exclusion -- dropping a video
 * plus its .srt must not queue the subtitle as a playlist item.
 */
export function shouldAttemptPath(p: string): boolean {
  const s = String(p || '').trim();
  if (!s) return false;
  if (isNetworkUrl(s)) return true;
  return !isSubtitlePath(s);
}
/** Folder scan: listed media only, playlists skipped (their
 *  entries are usually the same files, would duplicate). */
export function isScannableMediaPath(p: string): boolean {
  return isMediaPath(p) && !isPlaylistPath(p);
}

/**
 * Parse playlist/metafile text (.m3u/.pls/.asx/.wvx/.wmx/.ram/
 * .strm/.xspf) into entry strings, unresolved (caller resolves
 * relative to the playlist location). Pure, unit-tested.
 */
export function parsePlaylistEntries(text: string, ext: string): string[] {
  const body = String(text || '').replace(/^﻿/, '');
  const out: string[] = [];
  const e = ext.toLowerCase();
  if (e === 'asx' || e === 'wvx' || e === 'wmx' || e === 'xspf') {
    for (const m of body.matchAll(/(?:href\s*=\s*"([^"]+)"|<location>([^<]+)<\/location>)/gi)) {
      const v = (m[1] || m[2] || '').trim();
      if (v) out.push(v);
    }
    return out;
  }
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (e === 'pls') {
      const m = /^file\d+\s*=\s*(.+)$/i.exec(line);
      if (m) out.push(m[1].trim());
      continue;
    }
    // m3u / ram / strm: one entry per line; ram lines may carry
    // "--stop--" style suffixes after the URL.
    out.push(line.split(/\s+--/)[0].trim());
  }
  return out.filter(Boolean);
}

/**
 * Sniff a network stream whose URL has no (or an unknown)
 * extension, from Content-Type + first bytes: HLS playlist or
 * MPEG-TS sync pattern. Null = let libav probe it directly
 * (mp4/mkv/audio/... all probe fine by content).
 */
export function sniffStreamKind(contentType: string, head: Uint8Array): 'hls' | 'ts' | null {
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('mpegurl')) return 'hls';
  if (ct.includes('mp2t')) return 'ts';
  const text = new TextDecoder('utf-8', { fatal: false }).decode(head.subarray(0, 64)).trimStart();
  if (text.startsWith('#EXTM3U')) return 'hls';
  const syncAt = (off: number, stride: number) =>
    head.length > off + stride && head[off] === 0x47 && head[off + stride] === 0x47;
  if (syncAt(0, 188) || syncAt(4, 192)) return 'ts'; // TS / M2TS
  return null;
}

/**
 * Log-safe path description. The old load log hard-sliced the path
 * at 80 chars, so a long Chinese/Japanese filename lost its
 * extension in the log ("...めいさ.") and nobody could tell what
 * format was being opened (user log 2026-12-30 13:18, file stuck
 * at native "step open"). Keep head + tail so the extension and
 * the end of the name survive, and always append char length +
 * extension. This is ONLY for logs -- the full path is passed to
 * the native kernel unchanged (UTF-8 via napi_get_value_string_utf8).
 */
export function describePathForLog(p: string, max = 80): string {
  const s = String(p || '');
  const ext = extOf(s);
  const suffix = ` [chars=${s.length}${ext ? ` ext=.${ext}` : ' ext=none'}]`;
  if (s.length <= max) return s + suffix;
  const tailLen = 28;
  const headLen = Math.max(10, max - tailLen - 1);
  return `${s.slice(0, headLen)}…${s.slice(-tailLen)}${suffix}`;
}

/**
 * Pre-flight check for a local file before it reaches the native
 * kernel. Returns a user-facing Chinese error, or '' when the file
 * looks playable. A missing/empty/directory path must fail fast in
 * the UI instead of hanging inside avformat_open_input.
 */
export function localFileError(stat: { isFile: boolean; size: number } | null): string {
  if (!stat) return '文件不存在或无法访问（可能已被移动、删除，或下载未完成）';
  if (!stat.isFile) return '这不是一个文件（是文件夹或特殊文件），请选择视频/音频文件';
  if (!(stat.size > 0)) return '文件大小为 0（可能还没下载完成），请等下载完再播放';
  return '';
}

/**
 * Controller watchdog: if the native kernel produces neither
 * "started" nor "error-final" within this window after load/seek,
 * surface a timeout error and interrupt the kernel. The native
 * open/find_stream_info anti-wedge deadline (60s local) should
 * fire first; a slow-but-successful open plays (warn only), so
 * this watchdog must sit AFTER 60s or it would kill a 20s cold
 * open that was about to show a picture (user 2026-12-30
 * 13:50). UI-level guarantee against a black screen with no
 * feedback (user 2026-12-30: 打不开的样子).
 */
export const OPEN_WATCHDOG_MS = 65000;

/**
 * Byte ranges to pre-read into the OS page cache while the kernel
 * DLLs load on first play (user 2026-12-30: cold open of a 3.4GB
 * mp4 took loadCall 4.1s of serial kernel wait THEN openMs=8478;
 * the same file warm opened in 276ms). The demuxer touches the
 * head first (ftyp/probe/first packets), then -- for the common
 * non-faststart mp4 -- seeks to the tail for moov, then back to
 * the start. Warming head+tail during the otherwise disk-idle
 * kernel-load window overlaps the two serial waits. Capped so a
 * huge file never turns warming into a full download; moov for a
 * 2h file is a few MB of sample tables, well inside the tail cap.
 */
export interface WarmRange { offset: number; length: number }
export const WARM_HEAD_BYTES = 4 * 1024 * 1024;
export const WARM_TAIL_BYTES = 32 * 1024 * 1024;
export function warmRanges(size: number): WarmRange[] {
  if (!(size > 0)) return [];
  if (size <= WARM_HEAD_BYTES + WARM_TAIL_BYTES) return [{ offset: 0, length: size }];
  return [
    { offset: 0, length: WARM_HEAD_BYTES },
    { offset: size - WARM_TAIL_BYTES, length: WARM_TAIL_BYTES },
  ];
}

export function displayName(p: string): string {
  const s = String(p || '').trim();
  if (isNetworkUrl(s)) {
    try { const u = new URL(s); return decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || u.hostname); }
    catch { return s; }
  }
  return s.split(/[\\/]/).filter(Boolean).pop() || s;
}

/** Natural sort: ep2 < ep10, Chinese locale aware, case-insensitive. */
export function naturalCompare(a: string, b: string): number {
  const ax = displayName(a).toLowerCase().split(/(\d+)/);
  const bx = displayName(b).toLowerCase().split(/(\d+)/);
  for (let i = 0; i < Math.max(ax.length, bx.length); i++) {
    const x = ax[i] ?? ''; const y = bx[i] ?? '';
    if (x === y) continue;
    const xn = /^\d+$/.test(x); const yn = /^\d+$/.test(y);
    if (xn && yn) return Number(x) - Number(y);
    return x.localeCompare(y, 'zh-Hans-CN');
  }
  return a.localeCompare(b, 'zh-Hans-CN');
}
export function sortPlaylist(items: string[]): string[] {
  return [...new Set(items)].sort(naturalCompare);
}
/** Next index for auto-play; -1 when at end (no wrap). */
export function nextIndex(current: number, length: number): number {
  return current >= 0 && current + 1 < length ? current + 1 : -1;
}
export function prevIndex(current: number): number { return current > 0 ? current - 1 : -1; }
