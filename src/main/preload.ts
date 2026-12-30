import { contextBridge, ipcRenderer, webUtils } from 'electron';

const api = {
  getStore: () => ipcRenderer.invoke('store:get'),
  saveStore: (patch: unknown) => ipcRenderer.invoke('store:save', patch),
  about: () => ipcRenderer.invoke('app:about'),
  proxyView: () => ipcRenderer.invoke('app:proxy'),
  openFiles: () => ipcRenderer.invoke('dialog:openFiles'),
  openFolder: () => ipcRenderer.invoke('dialog:openFolder'),
  openSubtitle: () => ipcRenderer.invoke('dialog:openSubtitle'),
  expandPaths: (paths: string[]) => ipcRenderer.invoke('fs:expand', paths),
  importSubscriptionUrl: (url: string) => ipcRenderer.invoke('app:importSubscriptionUrl', url),
  pruneDead: (payload: { playlist: string[]; history: unknown[] }) => ipcRenderer.invoke('fs:pruneDead', payload),
  statFile: (path: string) => ipcRenderer.invoke('fs:stat', path),
  findSubtitle: (mediaPath: string) => ipcRenderer.invoke('fs:findSubtitle', mediaPath),
  readSubtitle: (path: string) => ipcRenderer.invoke('fs:readSubtitle', path),
  play: (url: string, rect: unknown, seekSec: number) => ipcRenderer.invoke('player:play', url, rect, seekSec),
  rect: (rect: unknown) => ipcRenderer.invoke('player:rect', rect),
  pause: (paused: boolean) => ipcRenderer.invoke('player:pause', paused),
  stop: () => ipcRenderer.invoke('player:stop'),
  seek: (sec: number) => ipcRenderer.invoke('player:seek', sec),
  volume: (v: number) => ipcRenderer.invoke('player:volume', v),
  mute: (m: boolean) => ipcRenderer.invoke('player:mute', m),
  speed: (x: number) => ipcRenderer.invoke('player:speed', x),
  aspect: (mode: number) => ipcRenderer.invoke('player:aspect', mode),
  subtitle: (text: string) => ipcRenderer.invoke('player:subtitle', text),
  screenshot: (label: string) => ipcRenderer.invoke('player:screenshot', label),
  showInFolder: (path: string) => ipcRenderer.invoke('app:showInFolder', path),
  setFullscreen: (on: boolean) => ipcRenderer.invoke('win:fullscreen', on),
  setModal: (open: boolean) => ipcRenderer.invoke('player:modal', open),
  openLogDir: () => ipcRenderer.invoke('app:openLogDir'),
  pathForFile: (file: File) => { try { return webUtils.getPathForFile(file); } catch { return ''; } },
  onState: (cb: (s: unknown) => void) => {
    const h = (_e: unknown, s: unknown) => cb(s);
    ipcRenderer.on('player:state', h);
    return () => ipcRenderer.removeListener('player:state', h);
  },
  onOpenPaths: (cb: (result: unknown) => void) => {
    const h = (_e: unknown, p: unknown) => cb(p);
    ipcRenderer.on('app:openPaths', h);
    return () => ipcRenderer.removeListener('app:openPaths', h);
  },
  onFullscreen: (cb: (on: boolean) => void) => {
    const h = (_e: unknown, on: boolean) => cb(on);
    ipcRenderer.on('win:fullscreenChanged', h);
    return () => ipcRenderer.removeListener('win:fullscreenChanged', h);
  },
};
contextBridge.exposeInMainWorld('tyt', api);
export type TytApi = typeof api;
