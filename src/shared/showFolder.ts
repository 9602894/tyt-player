// 显示所在目录 (user 2026-12-30 19:19): right-click a video
// and open its folder in Explorer with the file selected --
// actually opening the path, not just showing the path text.
// Pure plan logic so the branches are unit-testable; the main
// process supplies the existence checks and does the shell call.
import { isNetworkUrl } from './media';

export type ShowFolderAction = 'show-item' | 'open-dir' | 'network' | 'missing';
export interface ShowFolderPlan {
  action: ShowFolderAction;
  /** File to select (show-item) or folder to open (open-dir). */
  target: string;
  /** User-facing note; '' when the folder just opens. */
  message: string;
}

/** Parent folder of a Windows or POSIX path; '' when there is none. */
export function parentDir(p: string): string {
  const s = String(p || '').trim().replace(/[\\/]+$/, '');
  const i = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'));
  if (i < 0) return '';
  if (i === 0) return s[0]; // '/a.mp4' -> '/'
  const dir = s.slice(0, i);
  // 'D:\a.mp4' -> 'D:' must stay the drive root 'D:\'.
  return /^[A-Za-z]:$/.test(dir) ? `${dir}\\` : dir;
}

export function showFolderPlan(
  path: string,
  fileExists: boolean,
  dirExists: (dir: string) => boolean,
): ShowFolderPlan {
  const p = String(path || '').trim();
  if (!p) return { action: 'missing', target: '', message: '没有可打开的路径' };
  if (isNetworkUrl(p))
    return { action: 'network', target: '', message: '网络视频没有本地目录' };
  if (fileExists) return { action: 'show-item', target: p, message: '' };
  // File deleted/moved: still open its folder so the click is
  // never a no-op, and say why nothing is selected.
  const dir = parentDir(p);
  if (dir && dirExists(dir))
    return { action: 'open-dir', target: dir,
      message: `文件已不存在，已打开所在目录：${dir}` };
  return { action: 'missing', target: dir,
    message: `文件和所在目录都不存在：${dir || p}` };
}
