import { contextBridge, ipcRenderer } from 'electron';

export interface AuraDesktopBridge {
  isDesktop: boolean;
  platform: NodeJS.Platform;
  versions: {
    electron: string;
    chrome: string;
    node: string;
  };
  toggleFullscreen: () => Promise<boolean>;
  isFullscreen: () => Promise<boolean>;
}

const desktopBridge: AuraDesktopBridge = {
  isDesktop: true,
  platform: process.platform,
  versions: {
    electron: process.versions.electron ?? '',
    chrome: process.versions.chrome ?? '',
    node: process.versions.node ?? '',
  },
  toggleFullscreen: () => ipcRenderer.invoke('aura:toggle-fullscreen') as Promise<boolean>,
  isFullscreen: () => ipcRenderer.invoke('aura:is-fullscreen') as Promise<boolean>,
};

contextBridge.exposeInMainWorld('auraDesktop', desktopBridge);
