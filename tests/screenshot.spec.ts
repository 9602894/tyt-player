import { describe, expect, it } from 'vitest';
import { sanitizeShotName, shotFileName, stripExtension } from '../src/shared/screenshot';

describe('screenshot naming', () => {
  it('remark name + timestamp, extension stripped', () => {
    expect(shotFileName('我的备注', new Date(2026, 11, 30, 18, 50, 5)))
      .toBe('我的备注-20261230-185005.png');
    expect(shotFileName('movie.mp4', new Date(2026, 0, 2, 3, 4, 5)))
      .toBe('movie-20260102-030405.png');
  });
  it('windows-illegal chars replaced, never empty', () => {
    expect(sanitizeShotName('a/b:c*d?e"f<g>h|i\\j')).toBe('a_b_c_d_e_f_g_h_i_j');
    expect(sanitizeShotName('   ')).toBe('截图');
    expect(sanitizeShotName('name... ')).toBe('name');
    expect(sanitizeShotName('x'.repeat(200)).length).toBe(80);
  });
  it('stripExtension keeps dotfiles / no-ext names', () => {
    expect(stripExtension('noext')).toBe('noext');
    expect(stripExtension('.hidden')).toBe('.hidden');
    expect(stripExtension('a.b.mkv')).toBe('a.b');
  });
});
