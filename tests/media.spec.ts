import { describe, expect, it } from 'vitest';
import {
  ASSOCIATED_EXTS, AUDIO_EXTS, MEDIA_EXTS, PLAYLIST_EXTS, SUBTITLE_EXTS, VIDEO_EXTS,
  OPEN_WATCHDOG_MS, describePathForLog, displayName, extOf, localFileError, isAudioPath, isHlsUrl, isMediaPath, isNetworkUrl, isPlaylistPath,
  isScannableMediaPath, isSubtitlePath, isTsUrl, isVideoPath, naturalCompare, nextIndex,
  parsePlaylistEntries, prevIndex, shouldAttemptPath, sniffStreamKind, sortPlaylist,
  warmRanges, WARM_HEAD_BYTES, WARM_TAIL_BYTES,
} from '../src/shared/media';

describe('media kinds', () => {
  it('recognizes video/audio formats', () => {
    for (const f of ['a.mp4','a.MKV','a.avi','a.mov','a.flv','a.ts','a.m2ts','a.wmv','a.rmvb','a.webm','a.mpg','a.m4v','a.3gp'])
      expect(isMediaPath(f), f).toBe(true);
    for (const f of ['a.mp3','a.flac','a.aac']) { expect(isMediaPath(f)).toBe(true); expect(isAudioPath(f)).toBe(true); }
    expect(isMediaPath('a.txt')).toBe(false);
    expect(extOf('http://x/v.mp4?token=1')).toBe('mp4');
    expect(isHlsUrl('https://x/live.m3u8?t=1')).toBe(true);
    expect(isTsUrl('https://x/a.ts')).toBe(true);
    expect(isTsUrl('D:\\video\\a.ts')).toBe(false); // local ts = direct, no relay
  });
  it('display name', () => {
    expect(displayName('D:\\剧\\第01集.mp4')).toBe('第01集.mp4');
    expect(displayName('https://x.com/a/b%20c.mp4?t=1')).toBe('b c.mp4');
  });
});

describe('all formats (user: 要全部视频。音频格式)', () => {
  it('list is exhaustive, deduped, video/audio disjoint', () => {
    expect(VIDEO_EXTS.length).toBeGreaterThanOrEqual(110);
    expect(AUDIO_EXTS.length).toBeGreaterThanOrEqual(85);
    expect(new Set(MEDIA_EXTS).size).toBe(MEDIA_EXTS.length);
    expect(VIDEO_EXTS.filter((e) => AUDIO_EXTS.includes(e))).toEqual([]);
    expect(MEDIA_EXTS.length).toBe(VIDEO_EXTS.length + AUDIO_EXTS.length + PLAYLIST_EXTS.length);
  });
  it('obscure video containers are in', () => {
    for (const e of ['qt','f4v','mts','tp','trp','vob','mpe','m1v','m2v','mpv','ogv','ogm','mxf','gxf',
      'nut','ivf','amv','mtv','roq','bik','smk','nsv','pva','dvr-ms','wtv','tod','h264','hevc','swf','divx'])
      expect(isVideoPath(`x.${e}`), e).toBe(true);
  });
  it('obscure audio formats are in', () => {
    for (const e of ['wave','ape','m4b','oga','opus','wma','aiff','aif','au','snd','ra','amr','awb',
      'dts','ac3','eac3','mka','mp2','tta','wv','shn','dsf','dff','caf','voc','vox','mid','midi','kar','alac','spx'])
      expect(isAudioPath(`x.${e}`), e).toBe(true);
  });
  it('playlists recognized, subtitles and cue are not media', () => {
    for (const e of ['m3u','pls','asx','wvx','wmx','ram','strm']) {
      expect(isPlaylistPath(`x.${e}`), e).toBe(true);
      expect(isMediaPath(`x.${e}`), e).toBe(true);
      expect(isScannableMediaPath(`x.${e}`), e).toBe(false); // folder scan skips playlists
    }
    for (const e of SUBTITLE_EXTS) {
      expect(isMediaPath(`x.${e}`), e).toBe(false);
      expect(isSubtitlePath(`x.${e}`), e).toBe(true);
      expect(shouldAttemptPath(`x.${e}`), e).toBe(false);
    }
    expect(isMediaPath('album.cue')).toBe(false); // index, not media
    expect(isMediaPath('photo.jpg')).toBe(false);
    expect(isScannableMediaPath('a.mp4')).toBe(true);
    expect(isScannableMediaPath('a.flac')).toBe(true);
    expect(isScannableMediaPath('a.txt')).toBe(false);
  });
  it('case-insensitive, double extension not misjudged', () => {
    expect(isMediaPath('A.RMVB')).toBe(true);
    expect(isAudioPath('A.FlAc')).toBe(true);
    expect(extOf('movie.mp4.backup')).toBe('backup');
    expect(isMediaPath('movie.mp4.backup')).toBe(false);
    expect(extOf('noext')).toBe('');
    expect(extOf('http://x/live?file=a.m3u8')).toBe('');
  });
  it('unknown / extension-less explicit paths are attempted', () => {
    expect(shouldAttemptPath('D:\\v\\movie.dat')).toBe(true);
    expect(shouldAttemptPath('D:\\v\\movie')).toBe(true);
    expect(shouldAttemptPath('movie.mp4.backup')).toBe(true);
    expect(shouldAttemptPath('https://x/stream')).toBe(true);
    expect(shouldAttemptPath('rtsp://cam/live')).toBe(true);
    expect(isNetworkUrl('rtsp://cam/live')).toBe(true);
    expect(shouldAttemptPath('')).toBe(false);
  });
  it('file associations cover media except undecodable MIDI', () => {
    for (const e of ['mp4','rmvb','bik','flac','dsf','ape','m3u','strm'])
      expect(ASSOCIATED_EXTS, e).toContain(e);
    for (const e of ['mid','midi','kar','txt','jpg','srt','cue'])
      expect(ASSOCIATED_EXTS, e).not.toContain(e);
  });
  it('ts relay kinds + query strings', () => {
    expect(isTsUrl('https://x/a.mts?t=1')).toBe(true);
    expect(isTsUrl('https://x/a.mp4')).toBe(false);
    expect(isHlsUrl('https://x/a.m3u')).toBe(false);
  });
});

describe('playlist parsing', () => {
  it('m3u / pls / asx / ram / strm entries', () => {
    expect(parsePlaylistEntries('#EXTM3U\n#EXTINF:-1,a\nsong1.mp3\nhttp://x/b.flac\n', 'm3u'))
      .toEqual(['song1.mp3', 'http://x/b.flac']);
    expect(parsePlaylistEntries('[playlist]\nFile1=a.mp3\nTitle1=x\nFile2=http://x/b.ogg\n', 'pls'))
      .toEqual(['a.mp3', 'http://x/b.ogg']);
    expect(parsePlaylistEntries('<asx><entry><ref href="http://x/v.wmv"/></entry></asx>', 'asx'))
      .toEqual(['http://x/v.wmv']);
    expect(parsePlaylistEntries('http://x/a.rm --stop--\n', 'ram')).toEqual(['http://x/a.rm']);
    expect(parsePlaylistEntries('http://x/live.m3u8\n', 'strm')).toEqual(['http://x/live.m3u8']);
  });
});

describe('extension-less network sniffing', () => {
  it('content-type and magic bytes', () => {
    const enc = new TextEncoder();
    expect(sniffStreamKind('application/vnd.apple.mpegurl', new Uint8Array())).toBe('hls');
    expect(sniffStreamKind('video/mp2t', new Uint8Array())).toBe('ts');
    expect(sniffStreamKind('', enc.encode('#EXTM3U\n#EXT-X-VERSION:3\n'))).toBe('hls');
    const ts = new Uint8Array(564); ts[0] = 0x47; ts[188] = 0x47; ts[376] = 0x47;
    expect(sniffStreamKind('application/octet-stream', ts)).toBe('ts');
    const m2ts = new Uint8Array(600); m2ts[4] = 0x47; m2ts[196] = 0x47;
    expect(sniffStreamKind('', m2ts)).toBe('ts');
    expect(sniffStreamKind('video/mp4', enc.encode('....ftypisom'))).toBeNull();
  });
});

describe('playlist ordering', () => {
  it('natural sort ep2 < ep10, dedupe', () => {
    const list = sortPlaylist(['D:\\s\\ep10.mp4', 'D:\\s\\ep2.mp4', 'D:\\s\\ep1.mp4', 'D:\\s\\ep2.mp4']);
    expect(list.map(displayName)).toEqual(['ep1.mp4', 'ep2.mp4', 'ep10.mp4']);
    expect(naturalCompare('第2集.mp4', '第10集.mp4')).toBeLessThan(0);
  });
  it('next/prev bounds (auto-next stops at end)', () => {
    expect(nextIndex(0, 3)).toBe(1); expect(nextIndex(2, 3)).toBe(-1);
    expect(prevIndex(0)).toBe(-1); expect(prevIndex(2)).toBe(1);
  });
});

describe('open guard: long CJK filename / pre-flight / watchdog (user log 2026-12-30 打不开)', () => {
  it('log description keeps extension + length for long Chinese+Japanese names', () => {
    // Synthetic name with the same shape as the user log (long
    // Chinese title + Japanese kana + extension past char 80);
    // the old slice(0,80) log cut it at the extension dot.
    const name = 'D:\\下载目录\\TEST-001 一个很长很长的中文标题用来测试日志截断问题继续加长直到超过八十个字符仍然没有结束还要再加一段中文确保总长度足够长超过九十个字符才行啊 - さくらみこ.mp4';
    expect(name.length).toBeGreaterThan(80);
    const desc = describePathForLog(name);
    expect(desc).toContain('.mp4');
    expect(desc).toContain('ext=.mp4');
    expect(desc).toContain('chars=' + name.length);
    expect(desc).toContain('さくらみこ.mp4');
    expect(desc.length).toBeLessThan(name.length + 30);
    // Short paths pass through with the suffix only.
    expect(describePathForLog('D:\\v\\a.mkv')).toBe('D:\\v\\a.mkv [chars=10 ext=.mkv]');
    expect(describePathForLog('D:\\v\\noext')).toContain('ext=none');
  });
  it('local pre-flight: missing / directory / empty fail fast, real file passes', () => {
    expect(localFileError(null)).toContain('不存在');
    expect(localFileError({ isFile: false, size: 0 })).toContain('不是一个文件');
    expect(localFileError({ isFile: true, size: 0 })).toContain('大小为 0');
    expect(localFileError({ isFile: true, size: 12345 })).toBe('');
  });
  it('watchdog window is finite and after the native 60s anti-wedge deadline', () => {
    // Must not kill a slow cold open that is about to succeed:
    // native deadline is 60s anti-wedge, slow success plays.
    expect(OPEN_WATCHDOG_MS).toBeGreaterThan(60000);
    expect(OPEN_WATCHDOG_MS).toBeLessThanOrEqual(70000);
  });
});

describe('cold-open speed: cache warm ranges (user log 2026-12-30 打开太久)', () => {
  it('big moov-at-tail file warms head + tail only, capped', () => {
    const size = 3400 * 1024 * 1024; // user file shape: 3.4GB mp4
    const r = warmRanges(size);
    expect(r).toEqual([
      { offset: 0, length: WARM_HEAD_BYTES },
      { offset: size - WARM_TAIL_BYTES, length: WARM_TAIL_BYTES },
    ]);
    // Never a full-file read: total warmed is a small cap.
    expect(r.reduce((a, x) => a + x.length, 0)).toBeLessThanOrEqual(36 * 1024 * 1024);
  });
  it('small file warms whole, empty/invalid warms nothing', () => {
    expect(warmRanges(5 * 1024 * 1024)).toEqual([{ offset: 0, length: 5 * 1024 * 1024 }]);
    expect(warmRanges(0)).toEqual([]);
    expect(warmRanges(-1)).toEqual([]);
    expect(warmRanges(Number.NaN)).toEqual([]);
  });
});
