import { describe, expect, it } from 'vitest';
import { parentDir, showFolderPlan } from '../src/shared/showFolder';

describe('parentDir', () => {
  it('windows paths, drive root, posix, bare name', () => {
    expect(parentDir('D:\\下载\\电影.mp4')).toBe('D:\\下载');
    expect(parentDir('D:\\电影.mp4')).toBe('D:\\');
    expect(parentDir('D:\\下载\\')).toBe('D:\\');
    expect(parentDir('/home/u/a.mkv')).toBe('/home/u');
    expect(parentDir('/a.mkv')).toBe('/');
    expect(parentDir('a.mkv')).toBe('');
  });
});

describe('showFolderPlan 显示所在目录 (user 19:19)', () => {
  it('existing local file: open folder and select the file', () => {
    expect(showFolderPlan('D:\\下载\\电影.mp4', true, () => true))
      .toEqual({ action: 'show-item', target: 'D:\\下载\\电影.mp4', message: '' });
  });
  it('file deleted but folder there: open folder, say so', () => {
    const plan = showFolderPlan('D:\\下载\\电影.mp4', false, (d) => d === 'D:\\下载');
    expect(plan.action).toBe('open-dir');
    expect(plan.target).toBe('D:\\下载');
    expect(plan.message).toContain('文件已不存在');
  });
  it('file and folder both gone: explicit message, no silent no-op', () => {
    const plan = showFolderPlan('D:\\没了\\电影.mp4', false, () => false);
    expect(plan.action).toBe('missing');
    expect(plan.message).toContain('都不存在');
  });
  it('network URL: no local folder', () => {
    for (const u of ['https://example.com/a.mp4', 'rtsp://cam/live']) {
      const plan = showFolderPlan(u, false, () => true);
      expect(plan.action).toBe('network');
      expect(plan.message).toContain('网络视频没有本地目录');
    }
  });
  it('empty path', () => {
    expect(showFolderPlan('', false, () => true).action).toBe('missing');
  });
});
