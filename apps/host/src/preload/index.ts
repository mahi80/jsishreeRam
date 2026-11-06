import { contextBridge, ipcRenderer } from 'electron';

/**
 * The only bridge between main and any renderer.
 *
 * Note what is absent: there is no `getApiKey`. Keys live in the main process
 * and never cross this boundary - the renderer can set one and ask for a
 * masked summary, and that is all. A renderer that cannot read a key cannot
 * leak one, however it is compromised.
 */

const api = {
  // pairing / status
  newPairing: (): Promise<{
    url: string;
    dataUrl: string;
    /** Local certificate URL for a LAN pairing; null when pairing via the relay. */
    caUrl: string | null;
    relay: boolean;
    expiresInMs: number;
  } | null> => ipcRenderer.invoke('pair:new'),
  onStatus: (cb: (s: unknown) => void) => {
    const h = (_e: unknown, s: unknown) => cb(s);
    ipcRenderer.on('status', h);
    return () => ipcRenderer.off('status', h);
  },
  onLog: (cb: (line: string) => void) => {
    const h = (_e: unknown, l: string) => cb(l);
    ipcRenderer.on('log', h);
    return () => ipcRenderer.off('log', h);
  },
  allLogs: (): Promise<string[]> => ipcRenderer.invoke('log:all'),

  // session
  startSession: (channels: string[], profile?: string) =>
    ipcRenderer.invoke('session:start', channels, profile),
  stopSession: () => ipcRenderer.invoke('session:stop'),
  setDisclosed: (v: boolean) => ipcRenderer.invoke('session:disclosed', v),
  setProfile: (p: string) => ipcRenderer.invoke('session:profile', p),
  pinTier: (t: 'primary' | 'fast' | null) => ipcRenderer.invoke('session:pinTier', t),
  setPractice: (on: boolean) => ipcRenderer.invoke('session:practice', on),
  setAnswerPref: (pref: string) => ipcRenderer.invoke('session:answerPref', pref),
  setEnglishOnly: (on: boolean) => ipcRenderer.invoke('session:englishOnly', on),
  setRunCodeChecks: (on: boolean) => ipcRenderer.invoke('session:runCodeChecks', on),
  answerNow: () => ipcRenderer.invoke('session:answerNow'),
  screenshot: () => ipcRenderer.invoke('session:screenshot'),
  kick: (id: string) => ipcRenderer.invoke('device:kick', id),

  // capture targets (screens and individual windows)
  listTargets: (): Promise<{ id: string; name: string; kind: string }[]> =>
    ipcRenderer.invoke('capture:targets'),
  setTarget: (id: string) => ipcRenderer.invoke('capture:setTarget', id),
  testCapture: (): Promise<{ ok: boolean; info: string }> => ipcRenderer.invoke('capture:test'),
  forgetDevices: () => ipcRenderer.invoke('pair:forget'),
  setHotkey: (accel: string) => ipcRenderer.invoke('hotkey:set', accel),

  // keys - write-only from the renderer's point of view
  setKey: (provider: string, key: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('keys:set', provider, key),
  testKeys: () => ipcRenderer.invoke('keys:test'),

  // licensing
  licenseStatus: (): Promise<{
    enabled: boolean;
    licensed: boolean;
    machineId: string;
    plan: string | null;
    offlineGrace: boolean;
    message: string | null;
    /** Days left on the free trial, or null when not on one. */
    trialDaysLeft: number | null;
  } | null> => ipcRenderer.invoke('license:status'),
  activateLicense: (
    key: string,
  ): Promise<{ ok: true; receipt: string } | { ok: false; code: string; message: string }> =>
    ipcRenderer.invoke('license:activate', key),

  // capture renderer only
  onCaptureStart: (cb: (channels: string[]) => void) => {
    const h = (_e: unknown, c: string[]) => cb(c);
    ipcRenderer.on('capture:start', h);
    return () => ipcRenderer.off('capture:start', h);
  },
  onCaptureStop: (cb: () => void) => {
    const h = () => cb();
    ipcRenderer.on('capture:stop', h);
    return () => ipcRenderer.off('capture:stop', h);
  },
  sendPcm: (source: string, buf: ArrayBuffer) => ipcRenderer.send('capture:pcm', source, buf),
  onCaptureFrame: (cb: (name: string) => void) => {
    const h = (_e: unknown, n: string) => cb(n);
    ipcRenderer.on('capture:frame', h);
    return () => ipcRenderer.off('capture:frame', h);
  },
  sendFrame: (buf: ArrayBuffer) => ipcRenderer.send('capture:frameResult', buf),
  frameFailed: (reason: string) => ipcRenderer.send('capture:frameError', reason),
  captureLog: (line: string) => ipcRenderer.send('capture:log', line),
  /** A capture channel came up or went down, so consent can tell the truth. */
  captureChannel: (source: string, on: boolean) =>
    ipcRenderer.send('capture:channel', source, on),
};

contextBridge.exposeInMainWorld('ic', api);

export type IcApi = typeof api;
