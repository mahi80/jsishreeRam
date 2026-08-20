import { app, BrowserWindow, globalShortcut, ipcMain, safeStorage, session as electronSession, desktopCapturer, shell } from 'electron';
import { join } from 'node:path';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

import QRCode from 'qrcode';
import { preflight, type AudioSource, type ProviderId, type Tier } from '@ic/core';
import { PROTOCOL_VERSION, type PairPayload } from '@ic/protocol';
import { Hub } from './net/hub.ts';
import { PairingStore } from './net/pairing.ts';
import { startServer, type ServerHandle } from './net/server.ts';
import { interfaceSignature, qrCandidates } from './net/interfaces.ts';
import { SecretStore, redactSecrets } from './secrets/store.ts';
import { Session } from './session.ts';
import { listTargets } from './capture/targets.ts';
import { armedSource, deliverFrame, failFrame } from './capture/frame.ts';

/**
 * Ambient provider keys are deleted before anything can read them. An inherited
 * GOOGLE_API_KEY or ANTHROPIC_API_KEY from the shell would silently override
 * whatever the user configured in Settings, and the resulting "wrong key" bug
 * is invisible because both values look valid.
 */
delete process.env['ANTHROPIC_API_KEY'];
delete process.env['GOOGLE_API_KEY'];
delete process.env['GEMINI_API_KEY'];
delete process.env['GROQ_API_KEY'];

/**
 * Screenshot hotkey candidates, tried in order.
 *
 * Ctrl+Shift+S is one of the most contested combos on Windows - the Snipping
 * Tool, ShareX, dictation tools like Wispr Flow, and many editors all grab it.
 * globalShortcut.register can return true while another app's low-level
 * keyboard hook still swallows the keystroke first, so "it registered" does not
 * mean "it fires". We register the FIRST candidate that is not already claimed,
 * report which one won, and let the user override it.
 */
const HOTKEY_CANDIDATES = [
  'CommandOrControl+Shift+S',
  'CommandOrControl+Alt+S',
  'CommandOrControl+Shift+Space',
  'Alt+Shift+C',
  'CommandOrControl+Alt+C',
];
let activeHotkey = HOTKEY_CANDIDATES[0]!;

/**
 * Set BEFORE app.whenReady(): app.getPath('userData') is derived from the app
 * name, and the package is scoped ("@ic/host"), so without this the data
 * directory becomes AppData\Roaming\@ic/host - a forward slash inside a
 * Windows path. It half-works, which is worse than failing.
 */
app.setName('interview-copilot');

let mainWindow: BrowserWindow | null = null;
let captureWindow: BrowserWindow | null = null;
let server: ServerHandle | null = null;
let hub: Hub | null = null;
let pairing: PairingStore | null = null;
let sessionObj: Session | null = null;
let secrets: SecretStore | null = null;
let lastSignature = '';

const logLines: string[] = [];
function log(line: string): void {
  const stamped = `${new Date().toISOString().slice(11, 19)}  ${redactSecrets(line)}`;
  logLines.push(stamped);
  if (logLines.length > 500) logLines.shift();
  console.log(stamped);
  mainWindow?.webContents.send('log', stamped);
}

/**
 * Register a screenshot hotkey. Tries the preferred accelerator, then falls
 * through the candidate list until one is not already claimed by the OS.
 * Reports which one won so the UI can show it - a hotkey the user cannot see
 * is a hotkey they will assume is broken.
 */
function registerHotkey(preferred?: string): void {
  globalShortcut.unregisterAll();
  const order = preferred
    ? [preferred, ...HOTKEY_CANDIDATES.filter((c) => c !== preferred)]
    : HOTKEY_CANDIDATES;

  for (const candidate of order) {
    // isRegistered is true only if WE hold it; a rival app's hook does not show
    // here, so a successful register can still be shadowed - but this at least
    // skips the ones the OS refuses outright.
    if (globalShortcut.isRegistered(candidate)) continue;
    const ok = globalShortcut.register(candidate, () => {
      log(`hotkey ${candidate}: capturing screen`);
      void sessionObj?.answerFromScreen();
    });
    if (ok) {
      activeHotkey = candidate;
      log(`screenshot hotkey: ${candidate}`);
      pushStatus();
      return;
    }
  }
  log('no screenshot hotkey could be registered - use the Screenshot button, or the phone');
}

function pushStatus(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('status', {
    server: server ? { port: server.port, addresses: server.addresses } : null,
    devices: hub?.roster ?? [],
    session: sessionObj?.status ?? null,
    keys: secrets?.summary(['anthropic', 'groq']) ?? [],
    hotkey: {
      accelerator: activeHotkey,
      registered: globalShortcut.isRegistered(activeHotkey),
      choices: HOTKEY_CANDIDATES,
    },
  });
}

function createMainWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1_040,
    height: 720,
    show: false,
    // A PLAIN WINDOW, deliberately. No alwaysOnTop, no transparency, no frameless
    // overlay. Anything floating above other windows would be captured by screen
    // sharing, which is exactly what the phone-as-display design exists to avoid.
    alwaysOnTop: false,
    transparent: false,
    autoHideMenuBar: true,
    backgroundColor: '#0d0d0d',
    title: 'Interview Copilot',
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.mjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindow.once('ready-to-show', () => mainWindow?.show());
  mainWindow.on('closed', () => (mainWindow = null));

  // External links open in the real browser, never inside the app.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: 'deny' };
  });

  const devUrl = process.env['ELECTRON_RENDERER_URL'];
  if (devUrl) void mainWindow.loadURL(devUrl);
  else void mainWindow.loadFile(join(import.meta.dirname, '../renderer/renderer/index.html'));
}

/**
 * Hidden window that owns audio capture. It exists because getDisplayMedia and
 * getUserMedia are renderer-only APIs; it never shows anything, so there is
 * nothing on screen to appear in a screen share.
 */
function createCaptureWindow(): void {
  captureWindow = new BrowserWindow({
    show: false,
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.mjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      // Keep the audio graph running while hidden; Chromium otherwise throttles
      // timers in a backgrounded window and the capture stutters.
      backgroundThrottling: false,
    },
  });
  captureWindow.on('closed', () => (captureWindow = null));
  void captureWindow.loadFile(join(import.meta.dirname, '../renderer/capture/index.html'));
}

app.whenReady().then(async () => {
  secrets = new SecretStore();
  pairing = new PairingStore();

  // Remember paired devices across restarts. Holding sessions only in memory
  // meant every restart silently invalidated every phone and forced a fresh QR
  // scan, which is not what "paired" should mean. Encrypted with DPAPI because
  // a session id is a bearer credential for this machine.
  //
  // What this CANNOT survive is the laptop's IP changing: the credential is a
  // cookie, cookies are per-origin, and a new IP is a new origin to every
  // browser. A static DHCP reservation is the fix for that, not storage.
  const deviceFile = join(app.getPath('userData'), 'devices.enc');
  const remembered = pairing.usePersistence({
    load: () => {
      try {
        if (!existsSync(deviceFile) || !safeStorage.isEncryptionAvailable()) return null;
        return JSON.parse(safeStorage.decryptString(readFileSync(deviceFile)));
      } catch {
        // A blob from another user or machine will not decrypt. Expected, not
        // corruption - start fresh rather than crash.
        return null;
      }
    },
    save: (sessions) => {
      try {
        if (!safeStorage.isEncryptionAvailable()) return;
        writeFileSync(deviceFile, safeStorage.encryptString(JSON.stringify(sessions)));
      } catch (e) {
        log(`could not persist paired devices: ${String(e)}`);
      }
    },
  });
  if (remembered > 0) log(`${remembered} paired device(s) remembered - no re-scan needed`);

  /**
   * Windows system-audio loopback. `audio: 'loopback'` is Windows-only and is
   * the entire reason no virtual audio cable is needed.
   *
   * A video source MUST be supplied even though only audio is wanted:
   * getDisplayMedia({audio: true, video: false}) throws NotSupportedError on
   * Windows. The renderer drops the video track immediately.
   */
  electronSession.defaultSession.setDisplayMediaRequestHandler(
    (_request, callback) => {
      // ONE handler, two very different callers. When a frame capture is
      // armed, this request is a screenshot of a specific window and must NOT
      // carry loopback audio; otherwise it is the continuous audio capture.
      const frameTarget = armedSource();
      if (frameTarget) {
        callback({ video: frameTarget });
        return;
      }
      desktopCapturer
        .getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } })
        .then((sources) => {
          const screenSource = sources[0];
          if (!screenSource) return callback({});
          callback({ video: screenSource, audio: 'loopback' });
        })
        .catch(() => callback({}));
    },
    { useSystemPicker: false },
  );

  hub = new Hub(pairing, {
    onJoin: (d) => log(`device connected from ${d.address}`),
    onLeave: (d, reason) => log(`device left (${d.name}): ${reason}`),
    onRosterChange: () => pushStatus(),
    onMessage: (d, msg) => {
      if (msg.t === 'device.hello') {
        log(`${msg.name} joined [${msg.caps.join(', ')}]`);
        sessionObj?.broadcastConsent();
      } else if (msg.t === 'answer.request') {
        // withFrame means "capture my laptop and solve what is on it" - the
        // phone becomes the remote shutter, so your hands never go near the
        // laptop keyboard mid-interview.
        if (msg.withFrame) void sessionObj?.answerFromScreen();
        else sessionObj?.answerNow(msg.question);
      } else if (msg.t === 'capture.declined') {
        log(`capture declined by ${d.name}: ${msg.reason}`);
      }
    },
    onAudio: (_d, pcm) => sessionObj?.pushAudio('device_mic', pcm),
    onAudioState: (d, streaming) => {
      // The phone pairs AFTER the session starts, so its channel has to be
      // able to open mid-session rather than only at start().
      sessionObj?.setChannel('device_mic', streaming);
      log(`${d.name} microphone ${streaming ? 'streaming' : 'stopped'}`);
      pushStatus();
    },
    onBinary: (d, meta, data) => {
      log(`received ${meta.kind} from ${d.name} (${(data.length / 1024) | 0} KB)`);
      if (meta.kind === 'frame') void sessionObj?.answerFromImage(data);
    },
  });

  sessionObj = new Session({ hub, secrets, log, captureWindow: () => captureWindow });

  createMainWindow();
  createCaptureWindow();

  try {
    server = await startServer({
      certDir: join(app.getPath('userData'), 'certs'),
      staticDir: join(import.meta.dirname, '../pwa'),
      pairing,
      hub,
      onLog: log,
    });
  } catch (e) {
    log(`server failed to start: ${String(e)}`);
  }

  registerHotkey(secrets.preferredHotkey());

  // The QR encodes addresses, so it has to be reissued when they change.
  setInterval(() => {
    const sig = interfaceSignature();
    if (sig !== lastSignature) {
      lastSignature = sig;
      pushStatus();
    }
    pairing?.sweep();
  }, 5_000);

  setInterval(pushStatus, 1_000);
  lastSignature = interfaceSignature();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
  });
});

// -----------------------------------------------------------------------------
// IPC
// -----------------------------------------------------------------------------

ipcMain.handle('pair:new', async () => {
  if (!pairing || !server) return null;
  const token = pairing.issue();
  const hosts = qrCandidates();
  const payload: PairPayload = {
    v: PROTOCOL_VERSION,
    h: hosts,
    p: server.port,
    t: token,
    n: 'Interview Copilot',
  };
  // The token rides in the FRAGMENT: fragments are never sent to a server, so
  // it cannot land in an access log or a Referer header.
  const url = `https://${hosts[0]}:${server.port}/#${encodeURIComponent(JSON.stringify(payload))}`;
  const dataUrl = await QRCode.toDataURL(url, { margin: 1, width: 320, errorCorrectionLevel: 'M' });
  log(`pairing code issued (valid 120s)`);
  return { url, dataUrl, caUrl: `http://${hosts[0]}:18080/`, expiresInMs: 120_000 };
});

ipcMain.handle('session:start', (_e, channels: AudioSource[], profile?: string) => {
  sessionObj?.start(channels, profile);
  captureWindow?.webContents.send('capture:start', channels);
  pushStatus();
});

ipcMain.handle('session:stop', () => {
  captureWindow?.webContents.send('capture:stop');
  sessionObj?.stop();
  pushStatus();
});

ipcMain.handle('session:disclosed', (_e, v: boolean) => sessionObj?.setDisclosed(v));
ipcMain.handle('session:profile', (_e, p: string) => sessionObj?.setProfile(p || undefined));
ipcMain.handle('session:pinTier', (_e, t: Tier | null) => sessionObj?.pinTier(t));
ipcMain.handle('session:practice', (_e, on: boolean) => sessionObj?.setPracticeMode(on));
ipcMain.handle('session:answerNow', () => sessionObj?.answerNow());
ipcMain.handle('session:screenshot', () => sessionObj?.answerFromScreen());
ipcMain.handle('device:kick', (_e, id: string) => hub?.kick(id));
ipcMain.handle('capture:targets', () => listTargets());
ipcMain.handle('capture:test', () => sessionObj?.testCapture());
ipcMain.handle('hotkey:set', (_e, accel: string) => {
  secrets?.setPreferredHotkey(accel);
  registerHotkey(accel);
});
ipcMain.handle('pair:forget', () => {
  pairing?.revokeAll();
  for (const d of hub?.deviceList ?? []) hub?.kick(d.id);
  log('all paired devices forgotten');
  pushStatus();
});
ipcMain.handle('capture:setTarget', (_e, id: string) => {
  sessionObj?.setCaptureTarget(id);
  pushStatus();
});
ipcMain.on('capture:frameResult', (_e, buf: ArrayBuffer) => deliverFrame(Buffer.from(buf)));
ipcMain.on('capture:frameError', (_e, reason: string) => failFrame(reason));
ipcMain.handle('log:all', () => logLines);

/** Audio frames from the hidden capture renderer. */
ipcMain.on('capture:pcm', (_e, source: AudioSource, buf: ArrayBuffer) => {
  sessionObj?.pushAudio(source, new Int16Array(buf));
});
ipcMain.on('capture:log', (_e, line: string) => log(`capture: ${line}`));

/** Keys never travel back out - only a masked summary ever crosses IPC. */
ipcMain.handle('keys:set', async (_e, provider: ProviderId, key: string) => {
  try {
    secrets?.set(provider, key);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
});

ipcMain.handle('keys:test', async () => {
  if (!secrets) return null;
  const result = await preflight(secrets.all());
  log(`preflight: ${result.ok ? 'all required models live' : 'FAILED'}`);
  for (const line of result.summary.split('\n').filter(Boolean)) log(line.trim());
  return result;
});

// -----------------------------------------------------------------------------

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  sessionObj?.stop();
  hub?.close();
  void server?.close();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
