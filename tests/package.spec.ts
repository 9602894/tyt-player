import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
describe('product identity + single ijkplayer kernel', () => {
  const pkg = JSON.parse(read('package.json'));
  it('name/exe/install naming', () => {
    expect(pkg.build.productName).toBe('tyt万能播放器');
    expect(pkg.build.win.executableName).toBe('tyt-player');
    expect(pkg.build.nsis.shortcutName).toBe('tyt万能播放器');
    expect(pkg.build.nsis.artifactName).toContain('tyt-player-Setup');
    expect(pkg.build.nsis.deleteAppDataOnUninstall).toBe(false);
  });
  it('installer keeps data, defaults install dir tyt-player', () => {
    const nsh = read('build/installer.nsh');
    expect(nsh).toContain('StrCmp $R5 "data"');
    expect(nsh).toContain('Programs\\tyt-player');
    expect(nsh).not.toMatch(/RMDir \/r "\$INSTDIR"/);
  });
  it('only ijkplayer kernel, no other engines shipped', () => {
    const ctl = read('src/main/player/PlayerController.ts');
    const native = read('native/ijkplayer/ijkplayer_live.cpp');
    for (const banned of ['exoplayer', 'ExoPlayer', 'mpv', 'vlc', 'shaka', 'hls.js'])
      expect(ctl.toLowerCase()).not.toContain(banned.toLowerCase());
    expect(native).not.toContain('exoplayer');
    expect(ctl).toContain("this.profile = 'ijkplayer'");
    expect(pkg.dependencies).not.toHaveProperty('hls.js');
    expect(pkg.dependencies).not.toHaveProperty('mpegts.js');
  });
  it('honest kernel wording in README/about', () => {
    expect(read('README.md')).toContain('没有官方 ijkplayer 内核');
    expect(read('src/renderer/App.tsx')).toContain('不是官方 ijkplayer');
  });
});
