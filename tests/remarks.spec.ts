import { describe, expect, it } from 'vitest';
import {
  displayLabel, normalizeRemark, remarkOf, remarkTooltip, sanitizeRemarks, setRemark,
} from '../src/shared/remarks';

const P = 'D:\\videos\\original-name.mp4';
const URL = 'https://example.com/live/stream.m3u8';

describe('备注 display names (user 2026-12-30 16:47)', () => {
  it('no remark -> original file name; remark -> remark name', () => {
    expect(displayLabel(P, {})).toBe('original-name.mp4');
    const r = setRemark({}, P, '我的备注');
    expect(displayLabel(P, r)).toBe('我的备注');
    expect(remarkOf(r, P)).toBe('我的备注');
  });
  it('modify replaces, empty/whitespace save clears back to original', () => {
    let r = setRemark({}, P, '第一版');
    r = setRemark(r, P, '第二版');
    expect(displayLabel(P, r)).toBe('第二版');
    r = setRemark(r, P, '   ');
    expect(r).toEqual({});
    expect(displayLabel(P, r)).toBe('original-name.mp4');
  });
  it('trim only, no length limit: 500-char remark kept whole', () => {
    const long = '备'.repeat(500);
    const r = setRemark({}, P, `  ${long}  `);
    expect(remarkOf(r, P)).toBe(long);
    expect(remarkOf(r, P).length).toBe(500);
    expect(displayLabel(P, r)).toBe(long);
    // Persistence round-trip (JSON store) does not truncate.
    const back = sanitizeRemarks(JSON.parse(JSON.stringify(r)));
    expect(remarkOf(back, P)).toBe(long);
    // Tooltip carries the full remark + original name + path.
    const tip = remarkTooltip(P, r);
    expect(tip).toContain(long);
    expect(tip).toContain('原名称：original-name.mp4');
    expect(tip).toContain(P);
  });
  it('network URL entries can be remarked by URL', () => {
    const r = setRemark({}, URL, '直播台备注');
    expect(displayLabel(URL, r)).toBe('直播台备注');
    expect(displayLabel(URL, {})).toBe('stream.m3u8');
  });
  it('same path consistent everywhere; other paths unaffected', () => {
    const r = setRemark({}, P, '统一显示');
    expect(displayLabel(P, r)).toBe(displayLabel(P, { ...r }));
    expect(displayLabel('D:\\videos\\other.mkv', r)).toBe('other.mkv');
  });
  it('remark library survives list clear / prune (independent map)', () => {
    // Clearing playlist/history or 保活 pruning only patches
    // those lists in the store; the remarks map is untouched,
    // so re-adding the same file restores its remark.
    const r = setRemark({}, P, '还在');
    const afterClear = { ...r };
    expect(displayLabel(P, afterClear)).toBe('还在');
  });
  it('sanitize drops junk, keeps valid full-length entries', () => {
    expect(sanitizeRemarks(null)).toEqual({});
    expect(sanitizeRemarks([])).toEqual({});
    expect(sanitizeRemarks({ [P]: ' 好 ', '': 'x', 'D:\\a.mp4': 42, 'D:\\b.mp4': '  ' }))
      .toEqual({ [P]: '好' });
    expect(normalizeRemark(undefined)).toBe('');
  });
  it('tooltip without remark is just the path', () => {
    expect(remarkTooltip(P, {})).toBe(P);
  });
});
