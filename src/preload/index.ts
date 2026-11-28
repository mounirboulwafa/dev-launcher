import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron';
import type { Command, LogEvent, Response, StateEvent, StatsEvent } from '../core/protocol';

function subscribe<T>(channel: string, fn: (payload: T) => void): () => void {
  const handler = (_e: IpcRendererEvent, payload: T) => fn(payload);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.off(channel, handler);
}

const api = {
  cmd: (cmd: Command): Promise<Response> => ipcRenderer.invoke('dl:cmd', cmd),
  onState: (fn: (e: StateEvent) => void) => subscribe('dl:state', fn),
  onLogs: (fn: (e: LogEvent[]) => void) => subscribe('dl:logs', fn),
  onStats: (fn: (e: StatsEvent) => void) => subscribe('dl:stats', fn),
  onFocus: (fn: (appId: string) => void) => subscribe('dl:focus', fn),
  onMode: (fn: (m: { mode: 'embedded' | 'supervisor'; connected: boolean }) => void) => subscribe('dl:mode', fn),
  /** Absolute path of a dropped file/folder (File.path no longer exists in Electron). */
  pathForFile: (file: File): string => webUtils.getPathForFile(file),
};

export type DlApi = typeof api;

contextBridge.exposeInMainWorld('dl', api);
