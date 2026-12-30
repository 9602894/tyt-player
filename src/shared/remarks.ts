// 备注 (per-entry display names): user 2026-12-30 16:47 --
// right-click a playlist video and give it a different name shown
// only inside this program; the original file is never renamed.
// No remark -> original file name. Remarks are keyed by path
// (or URL) in the program data store, independent of the
// playlist/history lists: clearing a list or 保活 pruning a dead
// entry does not touch the remark library, so re-adding the
// same file (or the file coming back) restores its remark.
// Remark names have NO length limit (user supplement): no
// maxLength in the input, no truncation in storage; lists may
// ellipsize visually, the tooltip and editor keep the full text.
import { displayName } from './media';

export type Remarks = Record<string, string>;

/** Trim only; never truncate (no length limit by design). */
export function normalizeRemark(text: unknown): string {
  return typeof text === 'string' ? text.trim() : '';
}

export function remarkOf(remarks: Remarks | null | undefined, path: string): string {
  if (!remarks || !path) return '';
  return normalizeRemark(remarks[path]);
}

/** Set/replace a remark; empty (or whitespace) clears it. */
export function setRemark(remarks: Remarks, path: string, text: string): Remarks {
  const next = { ...remarks };
  const value = normalizeRemark(text);
  if (!path || !value) delete next[path];
  else next[path] = value;
  return next;
}

/** What the UI shows: remark if present, else original name. */
export function displayLabel(path: string, remarks: Remarks | null | undefined): string {
  return remarkOf(remarks, path) || displayName(path);
}

/** Hover text: full remark + original name + full path/URL. */
export function remarkTooltip(path: string, remarks: Remarks | null | undefined): string {
  const remark = remarkOf(remarks, path);
  if (!remark) return path;
  return `备注：${remark}\n原名称：${displayName(path)}\n${path}`;
}

/** Validate store data loaded from disk; keep full-length values. */
export function sanitizeRemarks(raw: unknown): Remarks {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Remarks = {};
  for (const [path, value] of Object.entries(raw as Record<string, unknown>)) {
    const remark = normalizeRemark(value);
    if (path && remark) out[path] = remark;
  }
  return out;
}
