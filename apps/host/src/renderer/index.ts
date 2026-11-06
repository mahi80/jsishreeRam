/**
 * Control panel.
 *
 * A plain window. It shows session state, pairing, keys and a log - and it is
 * never the place answers appear. Answers go to the phone, which is what keeps
 * the laptop screen clean enough to share.
 */

interface Status {
  server: { port: number; addresses: string[] } | null;
  devices: {
    deviceId: string;
    name: string;
    platform: string;
    caps: string[];
    role: string;
    address: string;
    status: string;
  }[];
  session: {
    running: boolean;
    startedAt: number | null;
    channels: string[];
    tier: string;
    degraded: boolean;
    transcriptLines: number;
    lastTtftMs: number | null;
    noiseFloorDb: Record<string, number>;
    captureTargetName: string;
    lastFramePreview: string | null;
    lastFrameInfo: string | null;
    cost: {
      asrUsd: number;
      llmUsd: number;
      asrRequests: number;
      llmRequests: number;
      billedAudioSeconds: number;
      actualAudioSeconds: number;
    };
  } | null;
  keys: { provider: string; present: boolean; last4: string | null }[];
  answerPref: string;
  runCodeChecks: boolean;
  hotkey: { accelerator: string; registered: boolean; choices: string[] };
  license: {
    enabled: boolean;
    licensed: boolean;
    machineId: string;
    plan: string | null;
    offlineGrace: boolean;
    message: string | null;
    trialDaysLeft: number | null;
  } | null;
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

// tabs
for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('.tab'))) {
  btn.addEventListener('click', () => {
    for (const b of Array.from(document.querySelectorAll('.tab'))) b.classList.remove('active');
    for (const p of Array.from(document.querySelectorAll('.panel'))) p.classList.add('hidden');
    btn.classList.add('active');
    $(`tab-${btn.dataset['tab']}`).classList.remove('hidden');
  });
}

// session controls
$('startBtn').addEventListener('click', async () => {
  const channels: string[] = [];
  if (($('chSystem') as HTMLInputElement).checked) channels.push('system_audio');
  if (($('chMic') as HTMLInputElement).checked) channels.push('host_mic');
  if (channels.length === 0) return;
  await window.ic.startSession(channels, ($('profile') as HTMLTextAreaElement).value);
});
$('stopBtn').addEventListener('click', () => window.ic.stopSession());
$('shotBtn').addEventListener('click', () => window.ic.screenshot());
$('answerBtn').addEventListener('click', () => window.ic.answerNow());
$('disclosed').addEventListener('change', (e) =>
  window.ic.setDisclosed((e.target as HTMLInputElement).checked),
);
$('saveProfile').addEventListener('click', () =>
  window.ic.setProfile(($('profile') as HTMLTextAreaElement).value),
);
$('practice').addEventListener('change', (e) =>
  window.ic.setPractice((e.target as HTMLInputElement).checked),
);
$('englishOnly').addEventListener('change', (e) =>
  window.ic.setEnglishOnly((e.target as HTMLInputElement).checked),
);
$('runCodeChecks').addEventListener('change', (e) =>
  window.ic.setRunCodeChecks((e.target as HTMLInputElement).checked),
);
$('answerPref').addEventListener('change', (e) =>
  window.ic.setAnswerPref((e.target as HTMLSelectElement).value),
);

async function refreshTargets(): Promise<void> {
  const sel = $('target') as HTMLSelectElement;
  const keep = sel.value;
  const targets = await window.ic.listTargets();
  sel.innerHTML =
    '<option value="screen">Active screen</option>' +
    targets
      .filter((t) => t.kind === 'window')
      .map((t) => `<option value="${escapeHtml(t.id)}">${escapeHtml(t.name)}</option>`)
      .join('');
  // A window id changes when its app restarts, so a stale pick is normal -
  // fall back to the screen rather than silently capturing the wrong thing.
  sel.value = Array.from(sel.options).some((o) => o.value === keep) ? keep : 'screen';
}

$('refreshTargets').addEventListener('click', () => void refreshTargets());
$('target').addEventListener('change', (e) =>
  window.ic.setTarget((e.target as HTMLSelectElement).value),
);
$('testShot').addEventListener('click', async () => {
  const info = $('shotInfo');
  info.textContent = 'capturing…';
  info.className = 'badge';
  const r = await window.ic.testCapture();
  info.textContent = r.info;
  info.className = `badge ${r.ok ? 'ok' : 'bad'}`;
});
$('forget').addEventListener('click', () => window.ic.forgetDevices());
$('hotkey').addEventListener('change', (e) => window.ic.setHotkey((e.target as HTMLSelectElement).value));
void refreshTargets();

// pairing
$('newPair').addEventListener('click', async () => {
  const r = await window.ic.newPairing();
  if (!r) return;
  $('qrWrap').innerHTML = `<img src="${r.dataUrl}" alt="Pairing QR code" width="320" height="320">`;
  // Relay pairings are already HTTPS, so the certificate card is wrong there -
  // showing a dead "—" link is how a user concludes pairing is broken.
  $('lanHelp').classList.toggle('hidden', r.relay);
  $('relayHelp').classList.toggle('hidden', !r.relay);
  if (r.caUrl) $('caUrl').textContent = r.caUrl;
  let left = Math.round(r.expiresInMs / 1000);
  const meta = $('pairMeta');
  const tick = () => {
    meta.textContent =
      left > 0 ? `Valid for ${left}s. One use only.` : 'Expired — generate a new code.';
    if (left-- > 0) setTimeout(tick, 1000);
  };
  tick();
});

// keys
for (const b of Array.from(document.querySelectorAll<HTMLButtonElement>('.keyrow button'))) {
  b.addEventListener('click', async () => {
    const provider = b.dataset['key']!;
    const input = $(`key${provider[0]!.toUpperCase()}${provider.slice(1)}`) as HTMLInputElement;
    // An empty field is a no-op, never a delete. The store treats '' as the
    // DELETE path, and this button says Save - so saving, seeing the field
    // blank itself, and clicking Save again wiped the key that had just been
    // stored. With Groq that is silent: ASR simply stops and the phone shows
    // nothing all interview.
    if (!input.value.trim()) {
      $('preflightOut').textContent = `${provider}: nothing entered — the stored key is unchanged.`;
      return;
    }
    const res = await window.ic.setKey(provider, input.value);
    // Clear immediately: a key sitting in a DOM input is a key in a heap dump.
    input.value = '';
    // Confirm on success too. The per-provider badges in the Keys tab are never
    // written by anything, so without this a save gave no feedback at all.
    $('preflightOut').textContent = res.ok
      ? `${provider}: saved. Use "Test keys" to verify it works.`
      : (res.error ?? 'failed to save');
  });
}
$('testKeys').addEventListener('click', async () => {
  $('preflightOut').textContent = 'checking...';
  const r = await window.ic.testKeys();
  $('preflightOut').textContent = r
    ? `${r.ok ? 'OK — every required model is live.' : 'FAILED'}\n${r.summary}`
    : 'unavailable';
});

// live status
function fmtUsd(n: number) {
  return `$${n.toFixed(n < 0.01 ? 4 : 2)}`;
}

// The IPC boundary is genuinely untyped - main serialises a plain object.
// Narrow once, here, rather than pretending the bridge is type-safe.
window.ic.onStatus((raw) => {
  const s = raw as Status;
  renderLicenseGate(s.license);
  const hk = $('hotkeyBadge');
  hk.textContent = s.hotkey.registered ? `${s.hotkey.accelerator} ready` : 'hotkey unavailable';
  hk.className = `badge ${s.hotkey.registered ? 'ok' : 'bad'}`;
  $('hotkeyHint').textContent = s.hotkey.registered
    ? `Press ${s.hotkey.accelerator} anywhere to capture the screen and send a solution to your phone.`
    : `${s.hotkey.accelerator} is held by another application, so use the Screenshot button instead.`;

  // Populate the hotkey picker once, then keep it reflecting the active choice.
  const hkSel = $('hotkey') as HTMLSelectElement;
  if (hkSel.options.length === 0 && s.hotkey.choices.length) {
    hkSel.innerHTML = s.hotkey.choices
      .map((c) => `<option value="${c}">${c.replace('CommandOrControl', 'Ctrl')}</option>`)
      .join('');
  }
  if (document.activeElement !== hkSel) hkSel.value = s.hotkey.accelerator;

  const prefSel = $('answerPref') as HTMLSelectElement;
  if (document.activeElement !== prefSel) prefSel.value = s.answerPref;

  const runChecks = $('runCodeChecks') as HTMLInputElement;
  if (document.activeElement !== runChecks) runChecks.checked = s.runCodeChecks;

  const running = !!s.session?.running;
  ($('startBtn') as HTMLButtonElement).disabled = running;
  ($('stopBtn') as HTMLButtonElement).disabled = !running;

  const rows: [string, string][] = [];
  rows.push(['Server', s.server ? `:${s.server.port} on ${s.server.addresses.join(', ')}` : 'not started']);
  rows.push(['Session', running ? `recording ${s.session!.channels.join(' + ')}` : 'idle']);
  if (s.session) {
    rows.push(['Model tier', s.session.degraded ? `${s.session.tier} (dropped for latency)` : s.session.tier]);
    if (s.session.lastTtftMs !== null) rows.push(['Last first-token', `${s.session.lastTtftMs} ms`]);
    rows.push(['Transcript', `${s.session.transcriptLines} segments`]);
    const c = s.session.cost;
    rows.push(['Cost', `${fmtUsd(c.asrUsd + c.llmUsd)} (${c.asrRequests} ASR, ${c.llmRequests} answers)`]);
    if (c.actualAudioSeconds > 0) {
      const waste = c.billedAudioSeconds / Math.max(c.actualAudioSeconds, 0.001);
      rows.push(['Billing overhead', `${waste.toFixed(2)}x audio sent`]);
    }
    for (const [ch, db] of Object.entries(s.session.noiseFloorDb)) {
      rows.push([`Noise floor (${ch})`, `${db} dBFS`]);
    }
  }
  rows.push([
    'Keys',
    s.keys.map((k) => `${k.provider}: ${k.present ? `••••${k.last4}` : 'not set'}`).join('  ·  ') || '—',
  ]);

  // The per-provider badges on the Keys tab. They shipped reading a literal
  // "—" because nothing ever wrote them, so a saved key looked identical to a
  // missing one - which is how an accidentally-deleted key stays unnoticed
  // until the interview.
  for (const k of s.keys) {
    const el = document.getElementById(`st${k.provider[0]!.toUpperCase()}${k.provider.slice(1)}`);
    if (!el) continue;
    el.textContent = k.present ? `saved ••••${k.last4}` : 'not set';
    el.className = `badge ${k.present ? 'ok' : 'bad'}`;
  }
  $('statusList').innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('');

  // Show the actual last capture. A black or blank frame is otherwise
  // invisible - the model answers plausibly from the transcript instead, and
  // the failure never surfaces.
  const preview = $('shotPreview') as HTMLImageElement;
  if (s.session?.lastFramePreview) {
    preview.src = s.session.lastFramePreview;
    preview.classList.remove('hidden');
  } else {
    preview.classList.add('hidden');
  }

  $('devices').innerHTML = s.devices.length
    ? s.devices
        .map(
          (d) => `<div class="device">
            <span class="dot ${d.status}"></span>
            <b>${escapeHtml(d.name)}</b>
            <span class="muted">${d.platform} · ${d.address} · ${d.caps.join(', ') || 'display'}</span>
            <button data-kick="${d.deviceId}">Remove</button>
          </div>`,
        )
        .join('')
    : '<span class="muted">No devices paired.</span>';

  for (const b of Array.from(document.querySelectorAll<HTMLButtonElement>('[data-kick]'))) {
    b.addEventListener('click', () => window.ic.kick(b.dataset['kick']!));
  }
});

const logOut = $('logOut');
window.ic.allLogs().then((lines) => {
  logOut.textContent = lines.join('\n');
});
window.ic.onLog((line) => {
  logOut.textContent += (logOut.textContent ? '\n' : '') + line;
  logOut.scrollTop = logOut.scrollHeight;
});

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );
}

// -----------------------------------------------------------------------------
// Licensing gate. A full-window overlay shown only when this build enforces
// licensing AND is not currently activated. When licensing is disabled (dev
// builds) the overlay never appears and nothing here runs.
// -----------------------------------------------------------------------------
function renderLicenseGate(lic: Status['license']): void {
  const gate = $('licenseGate');
  const locked = !!lic && lic.enabled && !lic.licensed;
  gate.classList.toggle('hidden', !locked);
  if (!lic) return;

  // Reflect an offline-grace state on the visible panel even when unlocked.
  const badge = $('licenseBadge');
  if (lic.enabled) {
    badge.classList.remove('hidden');
    // A trial user is "licensed", so the badge used to read exactly like a paid
    // one and the countdown - the single thing they need to know - appeared
    // nowhere, because the gate that renders `message` is hidden while
    // licensed. Show the days, in amber, so it is obvious a clock is running.
    if (lic.licensed && lic.trialDaysLeft !== null) {
      const d = lic.trialDaysLeft;
      badge.textContent = d === 0 ? 'trial · last day' : `trial · ${d} ${d === 1 ? 'day' : 'days'} left`;
      badge.className = 'badge warn';
    } else {
      badge.textContent = lic.licensed ? (lic.offlineGrace ? 'licensed · offline' : 'licensed') : 'not activated';
      badge.className = `badge ${lic.licensed ? 'ok' : 'bad'}`;
    }
  } else {
    badge.classList.add('hidden');
  }

  // Surface the licence note whenever there is one - not only when locked.
  const note = $('licenseNote');
  if (note) {
    const show = !locked && !!lic.message;
    note.classList.toggle('hidden', !show);
    if (show) note.textContent = lic.message;
  }

  if (locked) {
    $('licenseMachineId').textContent = lic.machineId;
    const msg = $('licenseGateMsg');
    if (lic.message) msg.textContent = lic.message;
  }
}

$('licenseCopyId').addEventListener('click', async () => {
  const id = $('licenseMachineId').textContent ?? '';
  try {
    await navigator.clipboard.writeText(id);
    const btn = $('licenseCopyId');
    const prev = btn.textContent;
    btn.textContent = 'Copied';
    setTimeout(() => (btn.textContent = prev), 1200);
  } catch {
    /* clipboard blocked - the id is on screen to copy manually */
  }
});

$('licenseActivateBtn').addEventListener('click', async () => {
  const input = $('licenseKey') as HTMLInputElement;
  const btn = $('licenseActivateBtn') as HTMLButtonElement;
  const out = $('licenseGateMsg');
  const key = input.value.trim();
  if (!key) {
    out.textContent = 'Enter your licence key.';
    return;
  }
  btn.disabled = true;
  out.textContent = 'Activating…';
  try {
    const res = await window.ic.activateLicense(key);
    if (res.ok) {
      out.textContent = 'Activated. Unlocking…';
      input.value = '';
    } else {
      out.textContent = res.message;
    }
  } finally {
    btn.disabled = false;
  }
});

// Prime the gate immediately, rather than waiting for the first status tick.
window.ic.licenseStatus().then(renderLicenseGate);
