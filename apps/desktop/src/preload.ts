import { contextBridge, ipcRenderer } from 'electron';
import { channels } from './contracts.ts';
import type { DesktopFilesBridge } from './contracts.ts';

const files: DesktopFilesBridge = Object.freeze({
  chooseDirectory: () => ipcRenderer.invoke(channels.chooseDirectory),
  browse: (input: { query?: string; content?: boolean }) => ipcRenderer.invoke(channels.browse, input),
  cancelBrowse: () => ipcRenderer.invoke(channels.cancelBrowse),
  revokeDirectory: () => ipcRenderer.invoke(channels.revoke),
  read: (path: string) => ipcRenderer.invoke(channels.read, path),
  propose: (input: { path: string; text: string }) => ipcRenderer.invoke(channels.propose, input),
  accept: (id: string) => ipcRenderer.invoke(channels.accept, id),
  reject: (id: string) => ipcRenderer.invoke(channels.reject, id),
  restore: (id: string) => ipcRenderer.invoke(channels.restore, id),
  generate: (input: { path: string; instruction: string }) => ipcRenderer.invoke(channels.generate, input),
  discover: (input: { instruction: string; allowProposals?: boolean }) => ipcRenderer.invoke(channels.discover, input),
  cancelGeneration: () => ipcRenderer.invoke(channels.cancel),
});
contextBridge.exposeInMainWorld('aiNotesFiles', files);
contextBridge.exposeInMainWorld('aiNotesDesktop', Object.freeze({
  modelStatus: () => ipcRenderer.invoke('ai-notes:model-status'),
  saveModelKey: (key: string) => ipcRenderer.invoke('ai-notes:model-save', key),
  removeModelKey: () => ipcRenderer.invoke('ai-notes:model-remove'),
  openFiles: () => ipcRenderer.invoke('ai-notes:open-files'),
}));
// Deliberately do not install the SDK's generic IPC bridge (authenticate/tokens).
contextBridge.exposeInMainWorld('requestAuth', (input: { provider: 'github' }) => ipcRenderer.invoke('ai-notes:auth-request', input));
ipcRenderer.on('better-auth:authenticated', () => {
  void ipcRenderer.invoke('ai-notes:auth-sync').catch(() => {
    window.dispatchEvent(new CustomEvent('ai-notes:auth-error', { detail: '无法同步桌面登录，请重新登录。' }));
  });
});
ipcRenderer.on('better-auth:error', () => {
  window.dispatchEvent(new CustomEvent('ai-notes:auth-error', { detail: '桌面登录未完成，请重试。' }));
});
