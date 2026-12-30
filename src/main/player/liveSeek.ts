// Live seekability helpers (user 2026-12-30: draggable progress
// where the source supports it, ijkplayer kernel).
// Pure functions so CI unit tests cover the decision logic without
// a Windows machine; the controller wires them to the relay/native.

export interface HlsWindow {
  endList: boolean;
  mediaSeq: number;
  /** segment durations in playlist order */
  durations: number[];
  urls: string[];
  windowDur: number;
  /** DVR/VOD window big enough to drag in; a 25s live window is not */
  seekable: boolean;
}

export const HLS_SEEK_MIN_WINDOW_SEC = 60;

export function parseHlsWindow(text: string, baseUrl: string): HlsWindow | null {
  if (!text.includes('#EXTM3U')) return null;
  if (text.includes('#EXT-X-STREAM-INF')) return null; // master, not media
  let mediaSeq = 0;
  let endList = false;
  const durations: number[] = [];
  const urls: string[] = [];
  let pendingDur = 0;
  for (const raw of text.split(/\r?\n/)) {
    const ln = raw.trim();
    if (ln.startsWith('#EXT-X-MEDIA-SEQUENCE:')) mediaSeq = Number(ln.split(':')[1]) || 0;
    else if (ln.startsWith('#EXT-X-ENDLIST')) endList = true;
    else if (ln.startsWith('#EXTINF:')) pendingDur = Number(ln.slice(8).split(',')[0]) || 0;
    else if (ln && !ln.startsWith('#')) {
      try { urls.push(new URL(ln, baseUrl).href); } catch { urls.push(ln); }
      durations.push(pendingDur);
      pendingDur = 0;
    }
  }
  if (!urls.length) return null;
  const windowDur = durations.reduce((a, b) => a + b, 0);
  return {
    endList, mediaSeq, durations, urls, windowDur,
    seekable: endList || windowDur >= HLS_SEEK_MIN_WINDOW_SEC,
  };
}

/** Segment sequence + in-window base seconds for a seek target. */
export function hlsSeekSeq(win: HlsWindow, targetSec: number): { seq: number; baseSec: number } {
  const target = Math.max(0, Math.min(targetSec, Math.max(0, win.windowDur - 1)));
  let acc = 0;
  for (let i = 0; i < win.durations.length; i++) {
    if (acc + win.durations[i] > target || i === win.durations.length - 1) {
      return { seq: win.mediaSeq + i, baseSec: acc };
    }
    acc += win.durations[i];
  }
  return { seq: win.mediaSeq, baseSec: 0 };
}

/** Base seconds (from window start) of a segment sequence. */
export function hlsSeqBaseSec(win: HlsWindow, seq: number): number {
  let acc = 0;
  for (let i = 0; i < win.durations.length && win.mediaSeq + i < seq; i++) acc += win.durations[i];
  return acc;
}

/**
 * File-like TS detection from a Range probe: 206 + finite total in
 * Content-Range means the server can serve byte offsets (seek by
 * restarting the relay at a byte offset). Live TS endpoints answer
 * 200/chunked with no total -> not seekable.
 */
export function tsRangeTotal(status: number, contentRange: string | undefined): number | null {
  if (status !== 206 || !contentRange) return null;
  const m = contentRange.match(/\/(\d+)\s*$/);
  if (!m) return null;
  const total = Number(m[1]);
  return total > 1024 * 1024 ? total : null;
}

export interface LiveSeekState {
  seekable: boolean;
  /** seconds; for byte-seek TS this is 100 (percent) */
  duration: number;
  position: number;
  /** true for HLS DVR (has a live edge to return to) */
  live: boolean;
  kind: 'none' | 'hls' | 'ts-bytes' | 'direct';
}

export const NO_SEEK: LiveSeekState = { seekable: false, duration: 0, position: 0, live: false, kind: 'none' };

/**
 * Progress normalization (user 2026-12-30: bar should start at 0,
 * it jumped far). Sources report absolute times: a DVR window may
 * start at seekable.start=3600, a TS segment PTS epoch may be huge,
 * and joining a window at its live edge is not position 0 of the
 * content. Display time is always relative to the seekable range
 * start: position = clamp(pos-start), duration = end-start, so
 * pos=start displays 0 and the ratio is (pos-start)/(end-start).
 * Seek targets map back with displayToAbsolute (round-trip).
 */
export function normalizeSeekRange(position: number, start: number, end: number): { position: number; duration: number; ratio: number } {
  const duration = Math.max(0, end - start);
  const pos = duration > 0 ? Math.max(0, Math.min(duration, position - start)) : 0;
  return { position: pos, duration, ratio: duration > 0 ? pos / duration : 0 };
}

export function displayToAbsolute(displaySec: number, start: number, end: number): number {
  const duration = Math.max(0, end - start);
  return start + Math.max(0, Math.min(duration, displaySec));
}

/**
 * First segment to play. ENDLIST (VOD/website video) starts at the
 * beginning (position 0); a live DVR window joins near the live
 * edge. The old pump always joined at edge-2, so a VOD playlist
 * started near its end and the bar jumped far from 0.
 */
export function hlsStartSeq(win: HlsWindow, seekSeq?: number): number {
  const edge = win.mediaSeq + win.urls.length - 1;
  if (seekSeq !== undefined) return Math.max(win.mediaSeq, Math.min(edge, seekSeq));
  if (win.endList) return win.mediaSeq;
  return Math.max(win.mediaSeq, edge - 2);
}

/**
 * Sliding DVR window: seconds of content that have dropped off the
 * window start since the anchor playlist. Display position is
 * anchorBase + nativePos - offset, so as the window slides at
 * playback rate the bar stays put instead of running past the end
 * or jumping when the playlist refreshes.
 */
export interface HlsWindowAnchor { mediaSeq: number; durations: number[]; offsetSec: number }
export function slideWindowAnchor(prev: HlsWindowAnchor | null, win: HlsWindow): HlsWindowAnchor {
  if (!prev || win.mediaSeq <= prev.mediaSeq) {
    return { mediaSeq: win.mediaSeq, durations: win.durations, offsetSec: prev?.offsetSec || 0 };
  }
  let dropped = 0;
  const n = Math.min(win.mediaSeq - prev.mediaSeq, prev.durations.length);
  for (let i = 0; i < n; i++) dropped += prev.durations[i];
  // Segments that dropped beyond the previous playlist length are
  // estimated at the last known segment duration.
  const extra = (win.mediaSeq - prev.mediaSeq) - n;
  if (extra > 0 && prev.durations.length) dropped += extra * prev.durations[prev.durations.length - 1];
  return { mediaSeq: win.mediaSeq, durations: win.durations, offsetSec: prev.offsetSec + dropped };
}

/**
 * Native position epoch guard: if the first reported position is
 * already beyond the whole duration, it carries an absolute PTS
 * epoch that was not rebased; that first value becomes the zero
 * base so playback displays from the seek target, not from epoch.
 * Returns the base to subtract (0 when position looks sane).
 */
export function nativeEpochBase(firstPos: number, duration: number, displayAtFirst: number): number {
  if (!(duration > 0) || !(firstPos > duration + 1)) return 0;
  return firstPos - Math.max(0, Math.min(duration, displayAtFirst));
}
