import { app, BrowserWindow, globalShortcut, ipcMain, Menu, nativeImage, safeStorage, session as electronSession, desktopCapturer, shell, Tray } from 'electron';
import { join } from 'node:path';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

import QRCode from 'qrcode';
import { preflight, type AnswerPreference, type AudioSource, type ProviderId, type Tier } from '@ic/core';
import { PROTOCOL_VERSION, type PairPayload } from '@ic/protocol';
import { Hub } from './net/hub.ts';
import { PairingStore } from './net/pairing.ts';
import { RelayClient } from './net/relay.ts';
import { startServer, type ServerHandle } from './net/server.ts';
import { interfaceSignature, qrCandidates } from './net/interfaces.ts';
import { SecretStore, redactSecrets } from './secrets/store.ts';
import { Session } from './session.ts';
import { listTargets } from './capture/targets.ts';
import { armedSource, deliverFrame, failFrame } from './capture/frame.ts';
import { LicenseManager } from './license/manager.ts';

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
  // Lead with modifier COMBOS, not bare F-keys. On many laptops (this HP
  // OmniBook included) the function row is wired to hardware media keys -
  // volume, brightness - unless Fn-lock is on, so F8 literally changes the
  // volume. A 2-3 modifier combo cannot collide with a media key.
  //
  // Ctrl+A is deliberately absent - a global Ctrl+A would hijack Select-All
  // across the whole system.
  'CommandOrControl+Shift+1',
  'CommandOrControl+Alt+S',
  'Alt+Shift+S',
  'CommandOrControl+Shift+Space',
  'CommandOrControl+Alt+C',
  // F-keys last, for anyone whose Fn-lock is on and wants a single press.
  'F8',
  'F9',
];
let activeHotkey = HOTKEY_CANDIDATES[0]!;

/**
 * Window show/hide global shortcuts. These toggle ONLY the visibility of the
 * desktop control panel - which never displays answers in the first place - and
 * are just keyboard access to the close-to-tray behaviour that already exists.
 * They do NOT touch the recording indicator or the consent broadcast: both live
 * on every paired phone and stay up whether or not this window is on screen, so
 * hiding the panel cannot hide from the other participants that the session is
 * being recorded.
 */
const HIDE_HOTKEY = 'CommandOrControl+Shift+2';
const SHOW_HOTKEY = 'CommandOrControl+Shift+0';

let tray: Tray | null = null;
/** Set true only by the tray's Quit item, so closing the window hides it. */
let reallyQuitting = false;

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
let licenseObj: LicenseManager | null = null;
/** Outbound relay transport, when IC_RELAY_URL is configured. */
let relayObj: RelayClient | null = null;
let lastSignature = '';
/** Kept so the server can be re-created verbatim after a network change. */
let serverOpts: Parameters<typeof startServer>[0] | null = null;
let rebinding = false;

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
/** Show (creating if needed) and focus the control panel. */
function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow();
    return;
  }
  mainWindow.show();
  mainWindow.focus();
}

/** Hide the control panel to the tray; the server and session keep running. */
function hideMainWindow(): void {
  mainWindow?.hide();
}

/**
 * Register the window show/hide shortcuts. Kept separate from the screenshot
 * hotkey and re-registered whenever that one is (registerHotkey calls
 * unregisterAll), so the pair survives an override of the screenshot key.
 */
function registerWindowHotkeys(): void {
  if (globalShortcut.register(HIDE_HOTKEY, hideMainWindow)) {
    log(`hide-window hotkey: ${HIDE_HOTKEY}`);
  }
  if (globalShortcut.register(SHOW_HOTKEY, showMainWindow)) {
    log(`show-window hotkey: ${SHOW_HOTKEY}`);
  }
}

function registerHotkey(preferred?: string): void {
  globalShortcut.unregisterAll();
  registerWindowHotkeys();
  const order = preferred
    ? [preferred, ...HOTKEY_CANDIDATES.filter((c) => c !== preferred)]
    : HOTKEY_CANDIDATES;

  for (const candidate of order) {
    // isRegistered is true only if WE hold it; a rival app's hook does not show
    // here, so a successful register can still be shadowed - but this at least
    // skips the ones the OS refuses outright.
    if (globalShortcut.isRegistered(candidate)) continue;
    const ok = globalShortcut.register(candidate, () => {
      if (!ensureLicensed()) return;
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

/**
 * Re-bind the HTTPS server after the machine's addresses change.
 *
 * The listeners AND the leaf certificate's SANs are pinned to the addresses
 * that existed at startup, while the pairing QR is built from the CURRENT ones.
 * Move from the desk Wi-Fi to the interview room's (or to a phone hotspot,
 * which the pairing tab itself recommends) and the QR points at a socket
 * nothing is listening on: the phone gets ERR_CONNECTION_REFUSED and only a
 * restart fixes it.
 *
 * Rebinding drops every connected socket, so it is deliberately NOT done while
 * a session is running or a device is paired and live - losing the phone
 * mid-interview is far worse than a stale QR. In that case just say so.
 */
async function rebindAfterNetworkChange(): Promise<void> {
  if (!serverOpts || rebinding) return;
  const live = (hub?.deviceList ?? []).length;
  if (sessionObj?.status.running || live > 0) {
    log('network changed, but a session/device is live - not rebinding. Restart to re-pair.');
    return;
  }
  rebinding = true;
  try {
    await server?.close();
    server = await startServer(serverOpts);
    log(`network changed - now listening on ${server.addresses.join('  ')}`);
  } catch (e) {
    log(`rebind after network change FAILED: ${String(e)} - restart the app to pair`);
  } finally {
    rebinding = false;
    pushStatus();
  }
}

function pushStatus(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('status', {
    server: server ? { port: server.port, addresses: server.addresses } : null,
    devices: hub?.roster ?? [],
    session: sessionObj?.status ?? null,
    keys: secrets?.summary(['anthropic', 'groq', 'openai']) ?? [],
    answerPref: sessionObj?.preference ?? 'best',
    runCodeChecks: sessionObj?.runCodeChecks ?? true,
    hotkey: {
      accelerator: activeHotkey,
      registered: globalShortcut.isRegistered(activeHotkey),
      choices: HOTKEY_CANDIDATES,
    },
    license: licenseObj?.status() ?? null,
  });
}

/**
 * Gate for every answer-producing action. Returns true when the app may run its
 * gated features. When it returns false it notifies the panel so the licence
 * screen can surface, and logs the block. Licensing that is not configured
 * (dev builds) always returns true - see license/manager.ts.
 */
function ensureLicensed(): boolean {
  if (!licenseObj || licenseObj.licensed) return true;
  log('blocked: this copy is not activated - enter a licence key to continue');
  pushStatus();
  // NEVER raise the panel while a session is live. The panel is hidden to the
  // tray during a call by design, and the screen is very likely being shared -
  // so a window titled "Interview Copilot" jumping to the foreground, stealing
  // focus, in front of the interviewer is precisely the outcome the whole
  // phone-as-display architecture exists to prevent (see createMainWindow).
  // The refusal is triggerable from the phone, so this was reachable without
  // the user touching the laptop at all. pushStatus() above has already lit the
  // gate in the panel for whenever they next look at it.
  if (!sessionObj?.status.running && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.show();
    mainWindow.focus();
  }
  return false;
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

  // Closing the window HIDES it rather than quitting - the server, the session
  // and the paired phone all keep running in the background. Only the tray's
  // Quit item actually exits. This is what lets you close the panel mid-call.
  mainWindow.on('close', (e) => {
    if (!reallyQuitting) {
      e.preventDefault();
      mainWindow?.hide();
      log('window hidden - still running in the tray. Right-click the tray icon to quit.');
    }
  });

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

/**
 * System tray. The app runs in the background from here - the icon stays put
 * when the window is closed, and its menu is the only way to actually quit.
 */
function createTray(): void {
  // A tiny generated icon, so no asset file is needed. A filled dot reads fine
  // at tray size and avoids shipping a .ico that must be found at runtime.
  const size = 16;
  const buf = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = x - 7.5;
      const dy = y - 7.5;
      const inside = dx * dx + dy * dy <= 42;
      const i = (y * size + x) * 4;
      buf[i] = 0x4a;
      buf[i + 1] = 0x8b;
      buf[i + 2] = 0xff;
      buf[i + 3] = inside ? 0xff : 0x00;
    }
  }
  const icon = nativeImage.createFromBuffer(buf, { width: size, height: size });
  tray = new Tray(icon);
  tray.setToolTip('Interview Copilot');
  const menu = Menu.buildFromTemplate([
    {
      label: 'Show window',
      click: showMainWindow,
    },
    {
      label: 'Stop session',
      click: () => {
        captureWindow?.webContents.send('capture:stop');
        sessionObj?.stop();
      },
    },
    { type: 'separator' },
    {
      label: 'Quit',
      click: () => {
        reallyQuitting = true;
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
  tray.on('double-click', showMainWindow);
}

app.whenReady().then(async () => {
  secrets = new SecretStore();
  pairing = new PairingStore();

  // One-time import of keys from a plaintext file the user controls, so keys
  // can be pasted once into a file instead of re-typed each session. Anything
  // found is moved into DPAPI-encrypted storage; the file is then ignored.
  const keysFile = join(app.getPath('userData'), 'keys.json');
  secrets.importFromFile(
    keysFile,
    (p) => {
      try {
        return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null;
      } catch {
        log(`keys.json present but could not be parsed - check it is valid JSON`);
        return null;
      }
    },
    (msg) => log(msg),
  );
  log(`keys can also be dropped in ${keysFile} (JSON: anthropic / groq / openai)`);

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
    onRosterChange: (roster) => {
      // Nobody is watching: stop capturing rather than mirror the screen at
      // 1 fps (and mix audio) for a phone that left or was kicked.
      if (roster.length === 0) {
        sessionObj?.setScreenLive(false);
        sessionObj?.setMonitor(false);
      }
      pushStatus();
    },
    onMessage: (d, msg) => {
      if (msg.t === 'device.hello') {
        log(`${msg.name} joined [${msg.caps.join(', ')}]`);
        sessionObj?.broadcastConsent();
      } else if (msg.t === 'answer.request') {
        // withFrame means "capture my laptop and solve what is on it" - the
        // phone becomes the remote shutter, so your hands never go near the
        // laptop keyboard mid-interview.
        if (!ensureLicensed()) return;
        if (msg.withFrame) void sessionObj?.answerFromScreen();
        else sessionObj?.answerNow(msg.question, msg.voiceAsk);
      } else if (msg.t === 'view.set') {
        // The phone's screen viewer and Listen button. Level-triggered, and the
        // host always answers with view.state so a lost request self-corrects.
        if (!ensureLicensed()) return;
        if (typeof msg.screen === 'boolean') sessionObj?.setScreenLive(msg.screen);
        if (typeof msg.monitor === 'boolean') sessionObj?.setMonitor(msg.monitor);
      } else if (msg.t === 'screen.snapshot') {
        if (!ensureLicensed()) return;
        void sessionObj?.snapshotForPhone();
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
      if (meta.kind === 'frame' && !ensureLicensed()) return;
      log(`received ${meta.kind} from ${d.name} (${(data.length / 1024) | 0} KB)`);
      if (meta.kind === 'frame') void sessionObj?.answerFromImage(data);
    },
  });

  // Licensing. Evaluated before the session/window so the gate is authoritative
  // on first paint and can be consulted from inside Session.answer(). When
  // licensing is not configured this is a no-op and the app is unlocked (dev
  // builds); a configured build requires activation.
  licenseObj = new LicenseManager(app.getPath('userData'), log);
  await licenseObj.refresh();
  if (licenseObj.enabled) {
    log(licenseObj.licensed ? 'licence: active' : 'licence: NOT activated - enter a key to unlock');
  }

  sessionObj = new Session({
    hub,
    secrets,
    log,
    captureWindow: () => captureWindow,
    isLicensed: () => licenseObj?.licensed ?? true,
  });
  // The persisted setting must survive a restart; the Session default is ON.
  sessionObj.setRunCodeChecks(secrets.runCodeChecksEnabled());

  createMainWindow();
  createCaptureWindow();
  createTray();

  serverOpts = {
    certDir: join(app.getPath('userData'), 'certs'),
    staticDir: join(import.meta.dirname, '../pwa'),
    pairing,
    hub,
    onLog: log,
  };
  try {
    server = await startServer(serverOpts);
  } catch (e) {
    log(`server failed to start: ${String(e)}`);
  }

  // Relay is optional and additive: without IC_RELAY_URL the app behaves
  // exactly as before (LAN only). With it, the host dials out so the phone can
  // be anywhere; the LAN server stays up as a fallback.
  const relayUrl = process.env['IC_RELAY_URL']?.trim();
  if (relayUrl && hub && pairing) {
    relayObj = new RelayClient({ baseUrl: relayUrl, hub, pairing, log });
    try {
      await relayObj.start();
    } catch (e) {
      log(`relay unavailable, pairing will use the LAN only: ${String(e)}`);
      relayObj = null;
    }
  }

  registerHotkey(secrets.preferredHotkey());

  // The QR encodes addresses, so it has to be reissued when they change.
  setInterval(() => {
    const sig = interfaceSignature();
    if (sig !== lastSignature) {
      lastSignature = sig;
      void rebindAfterNetworkChange();
      pushStatus();
    }
    pairing?.sweep();
  }, 5_000);

  setInterval(pushStatus, 1_000);

  // Re-verify the licence hourly so revocation and expiry take effect within a
  // long-running session, and a stale (offline) receipt refreshes once the
  // machine is back online. No-op when licensing is not configured.
  if (licenseObj?.enabled) {
    setInterval(() => void licenseObj?.refresh().then(pushStatus), 60 * 60 * 1000);
  }

  lastSignature = interfaceSignature();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
  });
});

// -----------------------------------------------------------------------------
// IPC
// -----------------------------------------------------------------------------

ipcMain.handle('pair:new', async () => {
  if (!pairing) return null;
  const hosts = qrCandidates();
  const port = server?.port ?? 443;
  // The relay removes the same-Wi-Fi requirement, so a laptop with no LAN
  // address can still issue a working QR.
  const relay = relayObj?.ready ? relayObj : null;
  // With no non-virtual IPv4 (Wi-Fi off, or only Hyper-V/WSL adapters up) this
  // used to build a QR for the literal https://undefined:18443/ and burn a
  // pairing token doing it.
  if (!relay && (hosts.length === 0 || !server)) {
    log(
      hosts.length === 0
        ? 'no reachable LAN address - connect to Wi-Fi, or set IC_RELAY_URL, before generating a pairing code'
        : 'local server is not running - set IC_RELAY_URL to pair over the relay',
    );
    return null;
  }
  // A QR for an address the server never bound to is a dead link; say so rather
  // than let it fail on the phone as ERR_CONNECTION_REFUSED.
  if (!relay && server!.addresses.length > 0 && !server!.addresses.includes(hosts[0]!)) {
    log(`WARNING: pairing at ${hosts[0]} but listening on ${server!.addresses.join(', ')} - restart if the phone cannot connect`);
  }
  const token = pairing.issue();
  if (relay) {
    // The relay must know the token BEFORE the code is shown; otherwise the
    // phone would scan a code the relay rejects.
    if (!relay.registerJoinToken(token)) log('relay not ready - the pairing code will not join through it');
  }
  const payload: PairPayload = {
    v: PROTOCOL_VERSION,
    h: hosts.length > 0 ? hosts : ['relay'],
    p: port,
    t: token,
    n: 'Interview Copilot',
    ...(relay && relay.roomId ? { r: relay.baseUrl, room: relay.roomId } : {}),
  };
  // The token rides in the FRAGMENT: fragments are never sent to a server, so
  // it cannot land in an access log or a Referer header.
  const base = relay ? relay.baseUrl : `https://${hosts[0]}:${port}`;
  const url = `${base}/#${encodeURIComponent(JSON.stringify(payload))}`;
  const dataUrl = await QRCode.toDataURL(url, { margin: 1, width: 320, errorCorrectionLevel: 'M' });
  log(`pairing code issued (valid 120s${relay ? ', via relay' : ''})`);
  return {
    url,
    dataUrl,
    caUrl: relay ? null : `http://${hosts[0]}:18080/`,
    relay: relay !== null,
    expiresInMs: 120_000,
  };
});

ipcMain.handle('session:start', (_e, channels: AudioSource[], profile?: string) => {
  if (!ensureLicensed()) return;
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
ipcMain.handle('session:englishOnly', (_e, on: boolean) => sessionObj?.setEnglishOnly(on));
ipcMain.handle('session:runCodeChecks', (_e, on: boolean) => {
  secrets?.setRunCodeChecks(on);
  sessionObj?.setRunCodeChecks(on);
  pushStatus();
});
ipcMain.handle('session:answerNow', () => {
  if (!ensureLicensed()) return;
  sessionObj?.answerNow();
});
ipcMain.handle('session:screenshot', () => {
  if (!ensureLicensed()) return;
  void sessionObj?.answerFromScreen();
});
ipcMain.handle('device:kick', (_e, id: string) => hub?.kick(id));
ipcMain.handle('capture:targets', () => listTargets());
ipcMain.handle('capture:test', () => sessionObj?.testCapture());
ipcMain.handle('hotkey:set', (_e, accel: string) => {
  secrets?.setPreferredHotkey(accel);
  registerHotkey(accel);
});
ipcMain.handle('session:answerPref', (_e, pref: AnswerPreference) => {
  sessionObj?.setAnswerPreference(pref);
  pushStatus();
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
/**
 * A capture channel came up or went down in the hidden renderer. Routed into
 * setChannel, which re-broadcasts consent - so the recording indicator on every
 * phone reflects what is ACTUALLY being captured rather than what was asked
 * for. Without this a failed system-audio bind left the bar claiming to record
 * call audio while the interviewer was never transcribed again.
 */
ipcMain.on('capture:channel', (_e, source: AudioSource, on: boolean) => {
  // The devicechange handler is debounced, so one of its timers can still fire
  // after the session stopped. Do not open a channel on a stopped session.
  if (!sessionObj?.status.running) return;
  if (!on) log(`capture: ${source} is DOWN - dropping it from the session`);
  sessionObj.setChannel(source, on);
  pushStatus();
});

/** Keys never travel back out - only a masked summary ever crosses IPC. */
ipcMain.handle('keys:set', async (_e, provider: ProviderId, key: string) => {
  try {
    secrets?.set(provider, key);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
});

ipcMain.handle('license:status', () => licenseObj?.status() ?? null);
ipcMain.handle('license:activate', async (_e, key: string) => {
  if (!licenseObj) return { ok: false, code: 'server', message: 'Licensing not ready.' };
  const result = await licenseObj.activate(key);
  pushStatus();
  return result;
});

ipcMain.handle('keys:test', async () => {
  if (!secrets) return null;
  const result = await preflight(secrets.all());
  log(`preflight: ${result.ok ? 'all required models live' : 'FAILED'}`);
  for (const line of result.summary.split('\n').filter(Boolean)) log(line.trim());
  return result;
});

// -----------------------------------------------------------------------------

app.on('before-quit', () => (reallyQuitting = true));

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  sessionObj?.stop();
  relayObj?.stop();
  hub?.close();
  void server?.close();
  tray?.destroy();
});

// Do NOT quit when the window closes - the app lives in the tray and keeps the
// server and session running. Only the tray Quit item exits.
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') return;
});
