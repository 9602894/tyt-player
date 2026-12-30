// External .srt parsing + cue lookup (pure logic, unit-tested).
export interface Cue { start: number; end: number; text: string }

function parseTime(s: string): number {
  const m = /(\d+):(\d{2}):(\d{2})[,.](\d{1,3})/.exec(s.trim());
  if (!m) return NaN;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4].padEnd(3, '0')) / 1000;
}

export function parseSrt(content: string): Cue[] {
  const text = String(content || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const cues: Cue[] = [];
  for (const block of text.split(/\n\s*\n/)) {
    const lines = block.split('\n').filter((l) => l.trim() !== '');
    const ti = lines.findIndex((l) => l.includes('-->'));
    if (ti < 0) continue;
    const [a, b] = lines[ti].split('-->');
    const start = parseTime(a); const end = parseTime(b || '');
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    const body = lines.slice(ti + 1).join('\n')
      .replace(/<[^>]+>/g, '').replace(/\{\\[^}]*\}/g, '').trim();
    if (body) cues.push({ start, end, text: body });
  }
  return cues.sort((x, y) => x.start - y.start);
}

export function cueAt(cues: Cue[], sec: number): string {
  // binary search last cue with start <= sec
  let lo = 0; let hi = cues.length - 1; let idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid].start <= sec) { idx = mid; lo = mid + 1; } else hi = mid - 1;
  }
  if (idx < 0) return '';
  return sec <= cues[idx].end ? cues[idx].text : '';
}
/** Same-name subtitle candidates for a media file path. */
export function subtitleCandidates(mediaPath: string): string[] {
  const base = mediaPath.replace(/\.[^.\\/]+$/, '');
  return [`${base}.srt`, `${base}.chs.srt`, `${base}.sc.srt`, `${base}.zh.srt`, `${base}.eng.srt`];
}
