/* =========================================================================
   Admin-Bereich (gemeinsamer Motor, Reise aus trip/trip.js)
   Wird nur im Admin-Modus (index.html?admin, admin.html) geladen.

   Sicherheitsmodell (GitHub Pages ist statisch, das Repo öffentlich):
   - Kosten und GitHub-Token liegen nur verschlüsselt im Repo: data/admin.enc.json
     (AES-256-GCM, Schlüssel aus dem Passwort per PBKDF2-SHA256, 600 000 Runden).
   - Ohne Passwort lässt sich nichts lesen und nichts schreiben. Der Code hier ist
     öffentlich und enthält keine Geheimnisse.
   - Schreiben (Fotos, Manifest, Kosten) geht über die GitHub-API mit dem Token
     aus dem entschlüsselten Bündel, als ein Commit auf main.
   - Löschanträge für Fotos liegen ebenfalls im verschlüsselten Bündel (nicht öffentlich).
     Wird ein Antrag angenommen, entfernt EIN Commit Foto, Vorschaubild, Manifest-Eintrag und Antrag.
   ========================================================================= */
(() => {
  'use strict';

  const REPO = TRIP.repo;          // aus trip/trip.js
  const ENC_PATH = 'data/admin.enc.json';
  const ITER = 600000;
  const MIN_PW = 12;
  const MAX_EDGE = 1600;       // längste Bildkante beim Hochladen
  const THUMB_EDGE = 360;      // Vorschaubild für Karten-Pins (img/thumb/)
  const JPEG_Q = 0.85;

  const CATEGORIES = TRIP.costCategories || ['Motorradmiete', 'Treibstoff', 'Unterkunft', 'Essen & Trinken', 'Fähren & Maut',
    'Flüge', 'Parks & Eintritte', 'Service & Ausrüstung', 'Versicherung', 'Sonstiges'];
  // CHF pro 1 Einheit. Platzhalter, im Kostenbereich anpassen.
  const DEFAULT_RATES = { CHF: 1, CLP: 0.00085, ARS: 0.0007, USD: 0.80, EUR: 0.94, ...(TRIP.rates || {}) };
  const DEFAULT_CUR = TRIP.currency || 'CLP';
  const TOTAL_KM = TRIP.totalKm;
  const TOTAL_DAYS = TRIP.totalDays;

  let session = null;          // { password, bundle: { token, kosten, kurse } }
  let costsDirty = false;
  let editId = null;
  let draft = null;            // Vorbelegung einer neuen Ausgabe (aus Lokal, Tag oder Hotel)

  /* ---------------- Hilfen ---------------- */
  const $ = id => document.getElementById(id);
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  function bytesToB64(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }
  function b64ToBytes(b64) {
    const s = atob(b64);
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }
  const utf8B64 = str => bytesToB64(enc.encode(str));
  const chf = n => 'CHF ' + (Math.round(n * 100) / 100).toLocaleString('de-CH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

  /* ---------------- Krypto ---------------- */
  async function deriveKey(password, salt, iter) {
    const base = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter },
      base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }
  async function encryptBundle(obj, password) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await deriveKey(password, salt, ITER);
    const data = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(obj))));
    return { v: 1, kdf: 'PBKDF2-SHA256', iter: ITER, cipher: 'AES-256-GCM', salt: bytesToB64(salt), iv: bytesToB64(iv), data: bytesToB64(data) };
  }
  async function decryptBundle(file, password) {
    const key = await deriveKey(password, b64ToBytes(file.salt), file.iter || ITER);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64ToBytes(file.iv) }, key, b64ToBytes(file.data));
    return JSON.parse(dec.decode(plain));
  }

  /* ---------------- GitHub ---------------- */
  async function gh(token, path, opts = {}) {
    const res = await fetch('https://api.github.com' + path, {
      ...opts,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: 'Bearer ' + token,
        'X-GitHub-Api-Version': '2022-11-28',
        ...(opts.body ? { 'Content-Type': 'application/json' } : {})
      }
    });
    if (!res.ok) {
      let msg = '';
      try { msg = (await res.json()).message || ''; } catch (e) {}
      const hint = res.status === 401 ? ' (Token ungültig oder abgelaufen)' : res.status === 403 || res.status === 404 ? ' (Token hat keinen Schreibzugriff auf das Repo)' : '';
      throw new Error(`GitHub ${res.status}${hint}${msg ? ': ' + msg : ''}`);
    }
    return res.status === 204 ? null : res.json();
  }
  const repoPath = p => `/repos/${REPO.owner}/${REPO.repo}${p}`;

  // Mehrere Dateien als EIN Commit auf main (ein Pages-Build statt vieler)
  async function commitFiles(token, files, message, onProgress) {
    if (!token) throw new Error('Noch kein GitHub-Token hinterlegt. Unter 🔐 «Token ersetzen» eintragen.');
    const ref = await gh(token, repoPath(`/git/ref/heads/${REPO.branch}`));
    const parent = await gh(token, repoPath(`/git/commits/${ref.object.sha}`));
    const tree = [];
    for (let i = 0; i < files.length; i++) {
      if (onProgress) onProgress(i, files.length);
      if (files[i].delete) { tree.push({ path: files[i].path, mode: '100644', type: 'blob', sha: null }); continue; }
      const blob = await gh(token, repoPath('/git/blobs'), { method: 'POST', body: JSON.stringify({ content: files[i].base64, encoding: 'base64' }) });
      tree.push({ path: files[i].path, mode: '100644', type: 'blob', sha: blob.sha });
    }
    const newTree = await gh(token, repoPath('/git/trees'), { method: 'POST', body: JSON.stringify({ base_tree: parent.tree.sha, tree }) });
    const commit = await gh(token, repoPath('/git/commits'), { method: 'POST', body: JSON.stringify({ message, tree: newTree.sha, parents: [parent.sha] }) });
    await gh(token, repoPath(`/git/refs/heads/${REPO.branch}`), { method: 'PATCH', body: JSON.stringify({ sha: commit.sha }) });
    return commit.sha;
  }

  async function saveBundle(message) {
    const file = await encryptBundle(session.bundle, session.password);
    await commitFiles(session.bundle.token, [{ path: ENC_PATH, base64: utf8B64(JSON.stringify(file, null, 1)) }], message);
  }

  /* ---------------- Oberfläche: Grundgerüst ---------------- */
  function injectUi() {
    const wrap = document.createElement('div');
    wrap.innerHTML = `
      <div id="admin-gate" class="fixed inset-0 z-[200] flex items-center justify-center p-4" style="background:rgba(7,7,10,0.96);">
        <div class="w-full max-w-md apple-surface rounded-2xl p-6" style="background:var(--surface-solid);">
          <div class="text-[11px] uppercase tracking-widest" style="color:var(--text-muted);">${esc(TRIP.title)}</div>
          <h2 class="text-xl font-semibold mt-1">🔐 Admin-Bereich</h2>
          <div id="admin-gate-body" class="mt-4 text-sm">Lade …</div>
          <div id="admin-gate-err" class="mt-3 text-xs text-[#ff453a] hidden"></div>
          <a href="./" class="block mt-5 text-xs underline" style="color:var(--text-muted);">Zur öffentlichen Seite</a>
        </div>
      </div>

      <div id="modal-costs" class="fixed inset-0 z-[75] hidden bg-black/70 flex items-stretch sm:items-center justify-center sm:p-4">
        <div id="costs-app" class="sp-app w-full sm:max-w-md h-full sm:h-[92vh] sm:rounded-[28px] overflow-hidden relative flex flex-col"></div>
      </div>

      <div id="modal-lokal" class="fixed inset-0 z-[120] hidden bg-black/80 p-4 flex items-center justify-center">
        <div class="w-full max-w-md max-h-full overflow-y-auto apple-surface rounded-2xl p-5" style="background:var(--surface-solid);">
          <div class="flex items-center justify-between mb-3">
            <h2 class="text-lg font-semibold" id="lokal-title">🍽️ Neuer Vorschlag</h2>
            <button onclick="closeModal('modal-lokal')" class="w-8 h-8 rounded-full flex items-center justify-center text-sm" style="background:var(--pill-res-bg);">✕</button>
          </div>
          <div id="lokal-body" class="text-sm"></div>
        </div>
      </div>

      <div id="modal-delreq" class="fixed inset-0 z-[120] hidden bg-black/80 p-4 flex items-center justify-center">
        <div class="w-full max-w-md apple-surface rounded-2xl p-5" style="background:var(--surface-solid);">
          <div class="flex items-center justify-between mb-3">
            <h2 class="text-lg font-semibold">🗑 Löschantrag</h2>
            <button onclick="closeModal('modal-delreq')" class="w-8 h-8 rounded-full flex items-center justify-center text-sm" style="background:var(--pill-res-bg);">✕</button>
          </div>
          <div id="delreq-body" class="text-sm"></div>
        </div>
      </div>

      <div id="modal-delreqs" class="fixed inset-0 z-[110] hidden bg-black/80 p-0 sm:p-4 flex items-center justify-center">
        <div class="w-full h-full sm:h-auto sm:max-h-[85%] max-w-xl apple-surface sm:rounded-2xl flex flex-col overflow-hidden" style="background:var(--surface-solid);">
          <div class="px-5 py-4 flex items-center justify-between shrink-0" style="border-bottom:1px solid var(--hairline); padding-top:calc(16px + env(safe-area-inset-top));">
            <div>
              <h2 class="text-lg font-semibold">🗑 Löschanträge</h2>
              <p class="text-[11px] mt-0.5" style="color:var(--text-muted);">Nur im Admin-Bereich sichtbar · verschlüsselt gespeichert</p>
            </div>
            <button onclick="closeModal('modal-delreqs')" class="w-8 h-8 rounded-full flex items-center justify-center text-sm" style="background:var(--pill-res-bg);">✕</button>
          </div>
          <div id="delreqs-body" class="flex-1 overflow-y-auto p-4 space-y-3" style="padding-bottom:calc(16px + env(safe-area-inset-bottom));"></div>
        </div>
      </div>

      <div id="modal-admin-settings" class="fixed inset-0 z-[75] hidden bg-black/85 p-4 flex items-center justify-center">
        <div class="w-full max-w-md apple-surface rounded-2xl p-6" style="background:var(--surface-solid);">
          <div class="flex items-center justify-between">
            <h2 class="text-lg font-semibold">🔐 Admin</h2>
            <button onclick="closeModal('modal-admin-settings')" class="w-8 h-8 rounded-full flex items-center justify-center text-sm" style="background:var(--pill-res-bg);">✕</button>
          </div>
          <div class="mt-4 space-y-5 text-sm">
            <div>
              <div class="font-medium">Passwort ändern</div>
              <input id="set-pw1" type="password" autocomplete="new-password" placeholder="Neues Passwort (mind. ${MIN_PW} Zeichen)" class="admin-input mt-2" />
              <input id="set-pw2" type="password" autocomplete="new-password" placeholder="Wiederholen" class="admin-input mt-2" />
              <button onclick="AdminApp.changePassword()" class="mt-2 px-3.5 py-2 rounded-full text-xs font-semibold bg-[#0A84FF] text-white">Passwort ändern</button>
            </div>
            <div>
              <div class="font-medium">GitHub-Token ersetzen</div>
              <input id="set-token" type="password" autocomplete="off" placeholder="github_pat_…" class="admin-input mt-2" />
              <button onclick="AdminApp.replaceToken()" class="mt-2 px-3.5 py-2 rounded-full text-xs font-semibold bg-[#0A84FF] text-white">Token ersetzen</button>
            </div>
            <div class="pt-2" style="border-top:1px solid var(--hairline);">
              <button onclick="AdminApp.logout()" class="mt-3 px-3.5 py-2 rounded-full text-xs font-semibold bg-[#ff453a] text-white">Abmelden</button>
            </div>
          </div>
        </div>
      </div>`;
    document.body.appendChild(wrap);
    const st = document.createElement('style');
    st.textContent = `
      .admin-input { width:100%; padding:9px 12px; border-radius:12px; font-size:13px; outline:none;
        background:var(--surface-elevated); color:var(--text); border:1px solid var(--hairline); }
      .admin-input:focus { border-color:#0a84ff; }
      .admin-btn { padding:9px 16px; border-radius:9999px; font-size:13px; font-weight:600; background:#0a84ff; color:#fff; }
      .admin-btn:disabled { opacity:.5; }
      .cost-table td, .cost-table th { padding:7px 8px; border-bottom:1px solid var(--hairline); text-align:left; white-space:nowrap; }
      .cost-table th { font-size:11px; font-weight:600; color:var(--text-muted); text-transform:uppercase; letter-spacing:.04em; }
      .cost-table td.num, .cost-table th.num { text-align:right; font-variant-numeric:tabular-nums; }
      .cost-bar { height:8px; border-radius:9999px; background:#30d158; }
      .sp-app { background:var(--surface-solid); color:var(--text); font-size:15px; }
      .sp-top { display:grid; grid-template-columns:1fr auto 1fr; align-items:center; gap:8px; padding:calc(10px + env(safe-area-inset-top)) 16px 8px; }
      .sp-top-title { font-weight:600; font-size:15px; text-align:center; }
      .sp-scroll { flex:1; overflow-y:auto; padding:6px 16px 16px; -webkit-overflow-scrolling:touch; }
      .sp-h1 { font-size:30px; font-weight:700; letter-spacing:-.02em; margin:4px 4px 14px; }
      .sp-card { background:var(--surface-elevated); border-radius:20px; overflow:hidden; }
      .sp-row { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:13px 18px; min-height:52px; }
      .sp-row + .sp-row, .sp-card > * + .sp-row { border-top:1px solid var(--hairline); }
      .sp-link { justify-content:center; color:#0A84FF; font-weight:500; }
      .sp-chev { color:var(--text-muted); font-weight:400; font-size:20px; line-height:1; }
      .sp-head { font-size:13px; font-weight:600; margin:22px 6px 7px; }
      .sp-pill { padding:8px 16px; border-radius:9999px; background:var(--surface-elevated); font-weight:500; font-size:14px; }
      .sp-circle { width:42px; height:42px; border-radius:9999px; background:var(--surface-elevated); display:flex; align-items:center; justify-content:center; font-size:20px; }
      .sp-ok { background:#30D158; color:#000; font-weight:700; }
      .sp-ok-pill { background:#30D158; color:#000; font-weight:600; }
      .sp-chip { padding:7px 18px; border-radius:9999px; background:var(--surface-elevated); color:#0A84FF; font-weight:600; font-size:13px; }
      .sp-title-in { width:100%; background:transparent; text-align:center; font-size:20px; padding:16px; outline:none; color:var(--text); }
      .sp-input { background:transparent; outline:none; color:var(--text); border:0; padding:2px 0; }
      .sp-input::placeholder, .sp-title-in::placeholder { color:var(--text-muted); }
      .sp-select { background:transparent; color:var(--text); font-weight:600; text-align:right; outline:none; max-width:60%; }
      .sp-switch { appearance:none; width:50px; height:30px; border-radius:9999px; background:rgba(120,120,128,.4); position:relative; transition:background .2s; cursor:pointer; }
      .sp-switch::after { content:''; position:absolute; top:2px; left:2px; width:26px; height:26px; border-radius:9999px; background:#fff; transition:left .2s; }
      .sp-switch:checked { background:#30D158; } .sp-switch:checked::after { left:22px; }
      .sp-bottom { position:absolute; left:0; right:0; bottom:0; display:flex; justify-content:space-between; align-items:center; padding:10px 18px calc(14px + env(safe-area-inset-bottom)); pointer-events:none; }
      .sp-tabs { display:flex; gap:4px; padding:5px; border-radius:9999px; background:var(--surface-elevated); box-shadow:0 6px 24px rgba(0,0,0,.35); pointer-events:auto; }
      .sp-tabs button { display:flex; flex-direction:column; align-items:center; font-size:11px; font-weight:600; padding:6px 16px; border-radius:9999px; color:var(--text-muted); }
      .sp-tabs button span { font-size:17px; line-height:1.2; }
      .sp-tabs button.on { background:rgba(10,132,255,.18); color:#0A84FF; }
      .sp-plus { width:60px; height:60px; border-radius:9999px; background:var(--surface-elevated); font-size:30px; font-weight:300; box-shadow:0 6px 24px rgba(0,0,0,.35); pointer-events:auto; }
      .sp-dim { position:absolute; inset:0; background:rgba(0,0,0,.45); }
      .sp-sheet { position:absolute; left:14px; right:14px; bottom:calc(18px + env(safe-area-inset-bottom)); background:var(--surface-elevated); border-radius:24px; padding:8px; box-shadow:0 10px 40px rgba(0,0,0,.5); }
      .sp-sheet-row { display:flex; align-items:center; gap:12px; width:100%; padding:12px 12px; border-radius:16px; }
      .sp-sheet-row:hover { background:rgba(127,127,127,.12); }
      .sp-avatar { width:40px; height:40px; border-radius:9999px; display:flex; align-items:center; justify-content:center; font-weight:700; font-size:14px; background:rgba(127,127,127,.18); flex-shrink:0; }
      .sp-avatar.on { background:#0A84FF; color:#fff; }
      .sp-step { width:30px; height:30px; border-radius:9999px; background:rgba(127,127,127,.18); font-weight:700; }
      .sp-seg { display:flex; padding:3px; border-radius:12px; background:var(--surface-elevated); margin-bottom:12px; }
      .sp-seg button { flex:1; padding:7px 0; border-radius:9px; font-size:13px; font-weight:600; color:var(--text-muted); }
      .sp-seg button.on { background:#0A84FF; color:#fff; }`;
    document.head.appendChild(st);
  }

  function gateError(msg) {
    const e = $('admin-gate-err');
    e.textContent = msg || '';
    e.classList.toggle('hidden', !msg);
  }

  async function loadEncFile() {
    const res = await fetch(`${ENC_PATH}?t=${Date.now()}`, { cache: 'no-store' });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Laden fehlgeschlagen (${res.status})`);
    return res.json();
  }

  function showLogin(file) {
    $('admin-gate-body').innerHTML = `
      <form id="admin-login" class="space-y-3">
        <input id="adm-pw" type="password" autocomplete="current-password" placeholder="Passwort" class="admin-input" autofocus />
        <button id="adm-login-btn" class="admin-btn w-full">Anmelden</button>
      </form>`;
    $('admin-login').addEventListener('submit', async ev => {
      ev.preventDefault();
      gateError('');
      const btn = $('adm-login-btn');
      btn.disabled = true; btn.textContent = 'Prüfe …';
      try {
        const pw = $('adm-pw').value;
        const bundle = await decryptBundle(file, pw);
        startSession(pw, bundle);
      } catch (e) {
        gateError('Passwort falsch.');
        btn.disabled = false; btn.textContent = 'Anmelden';
      }
    });
    setTimeout(() => $('adm-pw') && $('adm-pw').focus(), 50);
  }

  function showSetup() {
    $('admin-gate-body').innerHTML = `
      <p style="color:var(--text-muted);">Ersteinrichtung. Das Passwort schützt die Kosten und den GitHub-Zugang. Es wird nirgends gespeichert; geht es verloren, sind die Kosten nicht mehr lesbar.</p>
      <form id="admin-setup" class="space-y-3 mt-4">
        <input id="adm-s-pw1" type="password" autocomplete="new-password" placeholder="Passwort (mind. ${MIN_PW} Zeichen)" class="admin-input" />
        <input id="adm-s-pw2" type="password" autocomplete="new-password" placeholder="Passwort wiederholen" class="admin-input" />
        <input id="adm-s-token" type="password" autocomplete="off" placeholder="GitHub-Token (github_pat_…)" class="admin-input" />
        <details class="text-xs" style="color:var(--text-muted);">
          <summary class="cursor-pointer">So erstellst du den Token</summary>
          <ol class="list-decimal ml-4 mt-2 space-y-1">
            <li>GitHub → Settings → Developer settings → Personal access tokens → <b>Fine-grained tokens</b> → Generate new token.</li>
            <li>Repository access: <b>Only select repositories</b> → <b>${REPO.repo}</b>.</li>
            <li>Permissions → Repository → <b>Contents: Read and write</b>. Sonst nichts.</li>
            <li>Ablaufdatum setzen, Token kopieren und hier einfügen.</li>
          </ol>
        </details>
        <button id="adm-setup-btn" class="admin-btn w-full">Einrichten</button>
      </form>`;
    $('admin-setup').addEventListener('submit', async ev => {
      ev.preventDefault();
      gateError('');
      const pw1 = $('adm-s-pw1').value, pw2 = $('adm-s-pw2').value, token = $('adm-s-token').value.trim();
      if (pw1.length < MIN_PW) return gateError(`Das Passwort braucht mindestens ${MIN_PW} Zeichen.`);
      if (pw1 !== pw2) return gateError('Die Passwörter stimmen nicht überein.');
      if (!token) return gateError('Bitte den GitHub-Token einfügen.');
      const btn = $('adm-setup-btn');
      btn.disabled = true; btn.textContent = 'Richte ein …';
      try {
        await gh(token, repoPath(''));
        session = { password: pw1, bundle: { token, kosten: [], kurse: { ...DEFAULT_RATES } } };
        await saveBundle('Admin: verschlüsseltes Bündel angelegt');
        startSession(pw1, session.bundle);
        showToast('Eingerichtet. Kosten und Token liegen verschlüsselt im Repo.');
      } catch (e) {
        session = null;
        gateError(e.message);
        btn.disabled = false; btn.textContent = 'Einrichten';
      }
    });
  }

  function startSession(password, bundle) {
    bundle.kosten = Array.isArray(bundle.kosten) ? bundle.kosten : [];
    bundle.kurse = { ...DEFAULT_RATES, ...(bundle.kurse || {}) };
    // Ausgaben ohne eigenen Kurs behalten den bisherigen Tabellenkurs, damit neue EZB-Kurse alte Salden nicht verschieben
    bundle.kosten.forEach(k => { if (k.waehrung && k.waehrung !== 'CHF' && k.kurs == null && Number(bundle.kurse[k.waehrung]) > 0) k.kurs = Number(bundle.kurse[k.waehrung]); });
    bundle.loeschantraege = Array.isArray(bundle.loeschantraege) ? bundle.loeschantraege : [];
    if (!Array.isArray(bundle.personen) || !bundle.personen.length) bundle.personen = TRIP.persons.filter(p => p !== 'Gemeinsam');
    session = { password, bundle };
    $('admin-gate').remove();
    refreshCostPins();
    if (typeof afterLokaleChange === 'function') afterLokaleChange(true);
    syncDeleteRequests();
    // Aus der Fotogalerie oder Einzelansicht gekommen: dorthin zurück
    const q = new URLSearchParams(location.search);
    if (q.has('fotos') && typeof openStudioModal === 'function') setTimeout(openStudioModal, 300);
    if (q.get('foto') && typeof openLightboxByFile === 'function') setTimeout(() => openLightboxByFile(q.get('foto')), 900);
    if (!bundle.token) setTimeout(() => showToast('Angemeldet. Zum Speichern fehlt noch der GitHub-Token: 🔐 → «Token ersetzen».'), 400);
  }

  function requireSession() {
    if (!session) { showToast('Bitte zuerst anmelden.'); return false; }
    return true;
  }

  /* ---------------- Fotos veröffentlichen ---------------- */
  function resizeToJpegB64(file, maxEdge = MAX_EDGE, quality = JPEG_Q) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        const scale = Math.min(1, maxEdge / Math.max(img.naturalWidth, img.naturalHeight));
        const w = Math.round(img.naturalWidth * scale), h = Math.round(img.naturalHeight * scale);
        const c = document.createElement('canvas');
        c.width = w; c.height = h;
        const ctx = c.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        URL.revokeObjectURL(url);
        // Neu kodiert: entfernt EXIF samt GPS-Daten
        const dataUrl = c.toDataURL('image/jpeg', quality);
        resolve(dataUrl.slice(dataUrl.indexOf(',') + 1));
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error(`${file.name} lässt sich nicht lesen`)); };
      img.src = url;
    });
  }

  function buildManifest() {
    return photos.map(p => {
      const ep = getEffPhoto(p);
      return { file: ep.file, title: ep.title, cap: ep.cap || '', region: ep.region, stage: ep.stage || null, date: ep.date || '',
        tags: ep.tags || [], fav: ep.fav, blur: ep.blur, coords: ep.coords || null, time: ep.time || '', place: ep.place || '' };
    });
  }

  async function publishPhotos() {
    if (!requireSession()) return;
    const btn = $('btn-studio-publish');
    const pending = Object.entries(PENDING_UPLOADS);
    btn.disabled = true;
    try {
      const files = [];
      for (let i = 0; i < pending.length; i++) {
        btn.textContent = `Verkleinere ${i + 1}/${pending.length} …`;
        const [k, file] = pending[i];
        const p = photos.find(x => x.file.toLowerCase() === k);
        const name = p ? p.file : k;
        files.push({ path: `img/${name}`, base64: await resizeToJpegB64(file) });
        files.push({ path: `img/thumb/${name}`, base64: await resizeToJpegB64(file, THUMB_EDGE, 0.74) });
      }
      files.push({ path: 'img/manifest.json', base64: utf8B64(JSON.stringify(buildManifest(), null, 1)) });
      const msg = pending.length ? `Fotos: ${pending.length} hochgeladen, Manifest aktualisiert` : 'Fotos: Manifest aktualisiert';
      await commitFiles(session.bundle.token, files, msg, (i, n) => { btn.textContent = `Lade hoch ${i + 1}/${n} …`; });
      pending.forEach(([k]) => { delete PENDING_UPLOADS[k]; const p = photos.find(x => x.file.toLowerCase() === k); if (p) delete p.isNew; });
      if (typeof renderStudio === 'function') renderStudio();
      showToast(`Veröffentlicht (${pending.length} Fotos). Öffentlich sichtbar in etwa 1–2 Minuten.`);
    } catch (e) {
      showToast('Veröffentlichen fehlgeschlagen: ' + e.message);
    } finally {
      btn.disabled = false;
      btn.textContent = '⬆ Veröffentlichen';
    }
  }

  /* ---------------- Löschanträge ---------------- */
  function syncDeleteRequests() {
    Object.keys(DELETE_REQUESTS).forEach(k => delete DELETE_REQUESTS[k]);
    (session ? session.bundle.loeschantraege : []).forEach(a => { DELETE_REQUESTS[a.file.toLowerCase()] = a; });
    if (typeof renderStudio === 'function' && !$('modal-studio').classList.contains('hidden')) renderStudio();
    if (typeof renderLightbox === 'function' && !$('cinema-lightbox').classList.contains('hidden')) renderLightbox();
  }
  const photoByFile = file => photos.find(p => p.file.toLowerCase() === String(file).toLowerCase());

  function requestDelete(file) {
    if (!requireSession()) return;
    const p = photoByFile(file);
    if (!p) return;
    const open = DELETE_REQUESTS[p.file.toLowerCase()];
    $('delreq-body').innerHTML = `
      <div class="flex gap-3">
        <img src="${getThumbSrc(p.file)}" onerror="this.src='${getPhotoSrc(p.file)}'" class="w-20 h-20 rounded-lg object-cover shrink-0" alt="" />
        <div class="min-w-0">
          <div class="font-semibold truncate">${esc(getEffPhoto(p).title)}</div>
          <div class="text-[11px] font-mono truncate" style="color:var(--text-muted);">${esc(p.file)}</div>
          ${open ? `<div class="text-[11px] mt-1 text-[#ff453a]">Bereits beantragt von ${esc(open.von)} am ${esc(open.datum)}: «${esc(open.grund)}»</div>` : ''}
        </div>
      </div>
      ${open ? '' : `
      <label class="block text-xs mt-4" style="color:var(--text-muted);">Beantragt von</label>
      <select id="delreq-von" class="admin-input mt-1">${members().map(x => `<option>${esc(x)}</option>`).join('')}</select>
      <label class="block text-xs mt-3" style="color:var(--text-muted);">Grund</label>
      <textarea id="delreq-grund" rows="3" maxlength="300" class="admin-input mt-1" placeholder="z. B. unscharf, Doppel, Person möchte nicht gezeigt werden"></textarea>`}
      <div class="flex justify-end gap-2 mt-4">
        ${open ? `<button onclick="AdminApp.withdrawDelete('${esc(p.file)}')" class="px-3.5 py-2 rounded-full text-xs font-semibold" style="background:var(--pill-res-bg);">Antrag zurückziehen</button>
                  <button onclick="AdminApp.openDeleteRequests()" class="admin-btn">Zu den Anträgen</button>`
               : `<button onclick="closeModal('modal-delreq')" class="px-3.5 py-2 rounded-full text-xs font-semibold" style="background:var(--pill-res-bg);">Abbrechen</button>
                  <button id="delreq-send" onclick="AdminApp.submitDelete('${esc(p.file)}')" class="admin-btn" style="background:#ff453a;">🗑 Löschantrag stellen</button>`}
      </div>`;
    $('modal-delreq').classList.remove('hidden');
  }

  async function submitDelete(file) {
    const p = photoByFile(file);
    const grund = ($('delreq-grund').value || '').trim();
    if (!grund) { showToast('Bitte einen Grund angeben.'); return; }
    const btn = $('delreq-send');
    btn.disabled = true; btn.textContent = 'Speichere …';
    const a = { id: Date.now().toString(36), file: p.file, von: $('delreq-von').value, grund, datum: new Date().toLocaleDateString('de-CH') };
    session.bundle.loeschantraege.push(a);
    try {
      await saveBundle(`Fotos: Löschantrag für ${p.file}`);
      closeModal('modal-delreq');
      syncDeleteRequests();
      showToast('Löschantrag gestellt. Er erscheint unter 🗑 Löschanträge im Foto-Studio.');
    } catch (e) {
      session.bundle.loeschantraege = session.bundle.loeschantraege.filter(x => x.id !== a.id);
      showToast('Speichern fehlgeschlagen: ' + e.message);
      btn.disabled = false; btn.textContent = '🗑 Löschantrag stellen';
    }
  }

  async function dropRequest(file, msg) {
    const before = session.bundle.loeschantraege;
    session.bundle.loeschantraege = before.filter(x => x.file.toLowerCase() !== file.toLowerCase());
    try { await saveBundle(msg); syncDeleteRequests(); return true; }
    catch (e) { session.bundle.loeschantraege = before; showToast('Speichern fehlgeschlagen: ' + e.message); return false; }
  }
  async function withdrawDelete(file) {
    if (await dropRequest(file, `Fotos: Löschantrag für ${file} zurückgezogen`)) { closeModal('modal-delreq'); showToast('Antrag zurückgezogen.'); }
  }
  async function rejectDelete(file) {
    if (await dropRequest(file, `Fotos: Löschantrag für ${file} abgelehnt`)) { renderDeleteRequests(); showToast('Antrag abgelehnt, das Foto bleibt.'); }
  }

  async function approveDelete(file) {
    const p = photoByFile(file);
    if (!p) return;
    let usedIn = false;
    try { usedIn = (await (await fetch('index.html?t=' + Date.now(), { cache: 'no-store' })).text()).includes(`'${p.file}'`); } catch (e) {}
    if (!confirm(`«${getEffPhoto(p).title}» (${p.file}) endgültig löschen?` + (usedIn ? '\n\nHinweis: Das Foto ist fest in einer Etappe oder Story eingebunden; dort bleibt danach ein leerer Platz.' : ''))) return;
    const btn = $('delreq-ok-' + p.file.replace(/\W/g, '_'));
    if (btn) { btn.disabled = true; btn.textContent = 'Lösche …'; }
    const keepReq = session.bundle.loeschantraege;
    const idx = photos.indexOf(p);
    try {
      session.bundle.loeschantraege = keepReq.filter(x => x.file.toLowerCase() !== p.file.toLowerCase());
      photos.splice(idx, 1);
      const files = [];
      if (!p.isNew) {
        files.push({ path: `img/${p.file}`, delete: true });
        const th = await fetch(`img/thumb/${p.file}?t=${Date.now()}`, { method: 'HEAD', cache: 'no-store' }).catch(() => null);
        if (th && th.ok) files.push({ path: `img/thumb/${p.file}`, delete: true });
      }
      delete PENDING_UPLOADS[p.file.toLowerCase()];
      files.push({ path: 'img/manifest.json', base64: utf8B64(JSON.stringify(buildManifest(), null, 1)) });
      files.push({ path: ENC_PATH, base64: utf8B64(JSON.stringify(await encryptBundle(session.bundle, session.password), null, 1)) });
      await commitFiles(session.bundle.token, files, `Fotos: ${p.file} gelöscht (Löschantrag)`);
      syncDeleteRequests();
      MapEngine.refreshMarkers();
      renderDeleteRequests();
      if (typeof renderStudio === 'function') renderStudio();
      showToast(`${p.file} gelöscht. Öffentlich in etwa 1–2 Minuten.`);
    } catch (e) {
      session.bundle.loeschantraege = keepReq;
      if (!photos.includes(p)) photos.splice(idx, 0, p);
      showToast('Löschen fehlgeschlagen: ' + e.message);
      renderDeleteRequests();
    }
  }

  function renderDeleteRequests() {
    const list = session ? session.bundle.loeschantraege : [];
    $('delreqs-body').innerHTML = list.length ? list.map(a => {
      const p = photoByFile(a.file);
      const id = a.file.replace(/\W/g, '_');
      return `
        <div class="flex gap-3 p-3 rounded-xl" style="background:var(--surface-elevated);">
          <img src="${p ? getThumbSrc(p.file) : ''}" onerror="this.style.visibility='hidden'" onclick="openLightboxByFile('${esc(a.file)}')" class="w-20 h-20 rounded-lg object-cover shrink-0 cursor-pointer bg-black" alt="" />
          <div class="min-w-0 flex-1">
            <div class="font-semibold text-sm truncate">${esc(p ? getEffPhoto(p).title : a.file)}</div>
            <div class="text-[11px] font-mono truncate" style="color:var(--text-muted);">${esc(a.file)}${p ? '' : ' · nicht mehr vorhanden'}</div>
            <div class="text-xs mt-1">«${esc(a.grund)}»</div>
            <div class="text-[11px] mt-0.5" style="color:var(--text-muted);">${esc(a.von)} · ${esc(a.datum)}</div>
            <div class="flex flex-wrap gap-2 mt-2">
              <button onclick="AdminApp.rejectDelete('${esc(a.file)}')" class="px-3 py-1.5 rounded-full text-[11px] font-semibold" style="background:var(--pill-res-bg);">Ablehnen</button>
              <button id="delreq-ok-${id}" onclick="AdminApp.approveDelete('${esc(a.file)}')" class="px-3 py-1.5 rounded-full text-[11px] font-semibold text-white" style="background:#ff453a;">🗑 Foto löschen</button>
            </div>
          </div>
        </div>`;
    }).join('') : '<p class="text-sm" style="color:var(--text-muted);">Keine offenen Löschanträge. Einen Antrag stellst du in der Einzelansicht eines Fotos (🗑) oder im Kuratier-Modus.</p>';
  }
  function openDeleteRequests() {
    if (!requireSession()) return;
    closeModal('modal-delreq');
    renderDeleteRequests();
    $('modal-delreqs').classList.remove('hidden');
  }

  /* ---------------- Lokale (Restaurants und Stationen) ---------------- */
  const LOKALE_PATH = 'data/lokale.json';
  let lokalEditId = null;

  // Aktuellen Stand direkt aus dem Repo (nicht aus dem Pages-Cache), damit gleichzeitige Änderungen nicht verloren gehen
  async function loadLokaleFresh() {
    try {
      const r = await gh(session.bundle.token, repoPath(`/contents/${LOKALE_PATH}?ref=${REPO.branch}`));
      const arr = JSON.parse(dec.decode(b64ToBytes(r.content.replace(/\n/g, ''))));
      return Array.isArray(arr) ? arr : [];
    } catch (e) {
      if (/GitHub 404/.test(e.message)) return [];
      throw e;
    }
  }
  async function commitLokale(mutate, message) {
    if (!session.bundle.token) throw new Error('Noch kein GitHub-Token hinterlegt. Unter 🔐 «Token ersetzen» eintragen.');
    const list = await loadLokaleFresh();
    const next = mutate(list);
    next.sort(lokalSort);
    await commitFiles(session.bundle.token, [{ path: LOKALE_PATH, base64: utf8B64(JSON.stringify(next, null, 1) + '\n') }], message);
    LOKALE = next;
    afterLokaleChange(true);
  }
  // Koordinaten aus «Breite, Länge» oder einem Karten-Link (Google Maps @lat,lon / OSM mlat/mlon)
  function parseCoords(txt) {
    const t = String(txt || '').trim();
    if (!t) return null;
    let m = t.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/) || t.match(/[?&]q=(-?\d+\.\d+),\s*(-?\d+\.\d+)/) || t.match(/^(-?\d+(?:\.\d+)?)\s*[,; ]\s*(-?\d+(?:\.\d+)?)$/);
    if (m) return [Math.round(parseFloat(m[2]) * 1e5) / 1e5, Math.round(parseFloat(m[1]) * 1e5) / 1e5];
    const la = t.match(/mlat=(-?\d+\.\d+)/), lo = t.match(/mlon=(-?\d+\.\d+)/);
    if (la && lo) return [Math.round(parseFloat(lo[1]) * 1e5) / 1e5, Math.round(parseFloat(la[1]) * 1e5) / 1e5];
    return undefined;
  }

  function editLokal(id, stageId) {
    if (!requireSession()) return;
    const l = id ? LOKALE.find(x => x.id === id) : null;
    lokalEditId = l ? l.id : null;
    const cur = l || { stage: stageId || (STAGES[0] && STAGES[0].id), art: 'abend', status: 'vorschlag' };
    const opt = (obj, sel) => Object.entries(obj).map(([k, v]) => `<option value="${k}" ${k === sel ? 'selected' : ''}>${typeof v === 'string' ? v : v.icon + ' ' + v.label}</option>`).join('');
    $('lokal-title').textContent = l ? '✎ Lokal bearbeiten' : '🍽️ Neuer Vorschlag';
    $('lokal-body').innerHTML = `
      <div class="grid grid-cols-2 gap-2">
        <label class="col-span-2 text-xs" style="color:var(--text-muted);">Tag
          <select id="lk-stage" class="admin-input mt-1">${STAGES.map(s => `<option value="${s.id}" ${s.id === cur.stage ? 'selected' : ''}>${esc(s.day)} · ${esc(s.date)} ${esc(s.title)}</option>`).join('')}</select></label>
        <label class="text-xs" style="color:var(--text-muted);">Art
          <select id="lk-art" class="admin-input mt-1">${opt(LOKAL_ARTEN, cur.art)}</select></label>
        <label class="text-xs" style="color:var(--text-muted);">Zeit (optional)
          <input id="lk-zeit" class="admin-input mt-1" placeholder="z. B. 12:30" value="${esc(cur.zeit || '')}" /></label>
        <label class="col-span-2 text-xs" style="color:var(--text-muted);">Name
          <input id="lk-name" class="admin-input mt-1" placeholder="z. B. Chez Mike" value="${esc(cur.name || '')}" /></label>
        <label class="col-span-2 text-xs" style="color:var(--text-muted);">Ort / Adresse
          <input id="lk-ort" class="admin-input mt-1" placeholder="z. B. Saint-Malo, Rue …" value="${esc(cur.ort || '')}" /></label>
        <label class="col-span-2 text-xs" style="color:var(--text-muted);">Position (Breite, Länge oder Karten-Link)
          <div class="flex gap-2 mt-1">
            <input id="lk-coords" class="admin-input" placeholder="48.6493, -2.0257" value="${cur.coords ? cur.coords[1] + ', ' + cur.coords[0] : ''}" />
            <button type="button" onclick="AdminApp.findLokal()" id="lk-find" class="shrink-0 px-3 rounded-full text-xs font-semibold" style="background:var(--pill-res-bg);">📍 Suchen</button>
          </div>
          <span id="lk-find-res" class="block text-[11px] mt-1"></span></label>
        <label class="col-span-2 text-xs" style="color:var(--text-muted);">Link (Webseite, Google Maps …)
          <input id="lk-link" class="admin-input mt-1" placeholder="https://…" value="${esc(cur.link || '')}" /></label>
        <label class="col-span-2 text-xs" style="color:var(--text-muted);">Notiz (öffentlich sichtbar)
          <textarea id="lk-notiz" rows="2" maxlength="400" class="admin-input mt-1" placeholder="z. B. Galettes, unbedingt reservieren">${esc(cur.notiz || '')}</textarea></label>
        <label class="col-span-2 text-xs" style="color:var(--text-muted);">Status
          <select id="lk-status" class="admin-input mt-1">${opt(LOKAL_STATUS, cur.status || 'vorschlag')}</select></label>
      </div>
      <div class="flex justify-end gap-2 mt-4">
        <button onclick="closeModal('modal-lokal')" class="px-3.5 py-2 rounded-full text-xs font-semibold" style="background:var(--pill-res-bg);">Abbrechen</button>
        <button id="lk-save" onclick="AdminApp.saveLokal()" class="admin-btn">Speichern</button>
      </div>
      <p class="text-[11px] mt-3" style="color:var(--text-muted);">Vorschläge sind öffentlich auf der Seite sichtbar. «📍 Suchen» fragt OpenStreetMap (Nominatim) nach Name und Ort.</p>`;
    $('modal-lokal').classList.remove('hidden');
    setTimeout(() => $('lk-name') && $('lk-name').focus(), 50);
  }

  async function findLokal() {
    const q = [$('lk-name').value, $('lk-ort').value].map(x => x.trim()).filter(Boolean).join(', ');
    const res = $('lk-find-res');
    if (!q) { res.textContent = 'Bitte Name oder Ort eingeben.'; return; }
    res.textContent = 'Suche …';
    try {
      const st = STAGES.find(s => s.id === $('lk-stage').value);
      const vb = st && st.coords ? `&viewbox=${st.coords[0] - 0.6},${st.coords[1] + 0.4},${st.coords[0] + 0.6},${st.coords[1] - 0.4}` : '';
      const r = await fetch(`https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&accept-language=de${vb}&q=${encodeURIComponent(q)}`);
      const a = await r.json();
      if (!a.length) { res.textContent = 'Nichts gefunden. Position von Hand oder als Karten-Link eintragen.'; return; }
      const lat = Math.round(parseFloat(a[0].lat) * 1e5) / 1e5, lon = Math.round(parseFloat(a[0].lon) * 1e5) / 1e5;
      $('lk-coords').value = `${lat}, ${lon}`;
      res.textContent = 'Gefunden: ' + a[0].display_name;
    } catch (e) { res.textContent = 'Suche fehlgeschlagen: ' + e.message; }
  }

  async function saveLokal() {
    const name = $('lk-name').value.trim();
    if (!name) { showToast('Bitte einen Namen angeben.'); return; }
    const coords = parseCoords($('lk-coords').value);
    if (coords === undefined) { showToast('Position nicht erkannt: «Breite, Länge» oder einen Karten-Link eintragen.'); return; }
    const link = $('lk-link').value.trim();
    if (link && !/^https?:\/\//.test(link)) { showToast('Der Link muss mit https:// beginnen.'); return; }
    const entry = {
      id: lokalEditId || uid(),
      stage: $('lk-stage').value, art: $('lk-art').value, name,
      ort: $('lk-ort').value.trim(), zeit: $('lk-zeit').value.trim(), coords,
      link, notiz: $('lk-notiz').value.trim(), status: $('lk-status').value
    };
    Object.keys(entry).forEach(k => { if (entry[k] === '' || entry[k] === null) delete entry[k]; });
    const btn = $('lk-save');
    btn.disabled = true; btn.textContent = 'Speichere …';
    try {
      const st = STAGES.find(s => s.id === entry.stage);
      await commitLokale(list => [...list.filter(x => x.id !== entry.id), entry], `Kulinarik: ${entry.name} (${st ? st.day : entry.stage})`);
      closeModal('modal-lokal');
      showToast('Gespeichert. Öffentlich sichtbar in etwa 1–2 Minuten.');
    } catch (e) {
      showToast('Speichern fehlgeschlagen: ' + e.message);
      btn.disabled = false; btn.textContent = 'Speichern';
    }
  }

  async function deleteLokal(id) {
    if (!requireSession()) return;
    const l = LOKALE.find(x => x.id === id);
    if (!l || !confirm(`«${l.name}» entfernen?`)) return;
    try {
      await commitLokale(list => list.filter(x => x.id !== id), `Kulinarik: ${l.name} entfernt`);
      showToast('Entfernt.');
    } catch (e) { showToast('Entfernen fehlgeschlagen: ' + e.message); }
  }

  /* ---------------- Kosten mit Aufteilung (wie Splid) ----------------
     Jede Ausgabe: wer bezahlt hat, auf wen sie verteilt wird (gleich, nach Anteilen oder Beträgen),
     Verknüpfung zu Tag, Lokal (Kulinarik) oder Hotel, Ort mit Koordinaten.
     «Gemeinsam» = gemeinsame Kasse: zählt zu den Kosten, nicht zum Ausgleich zwischen Personen.
     Ausgleichszahlungen sind Einträge mit typ 'ausgleich' (von bezahltVon an an). */
  function members() {
    const p = session && Array.isArray(session.bundle.personen) && session.bundle.personen.length ? session.bundle.personen : TRIP.persons;
    return p.filter(x => x && x !== 'Gemeinsam');
  }
  function payers() { return [...members(), 'Gemeinsam']; }
  // Kurs pro Ausgabe (z. B. aus dem Splid-Import), sonst der Kurs der Währung
  // Abrechnungswährung: alle Salden, Summen und Zahlungen. Die Kurstabelle bleibt in CHF pro Einheit.
  function baseCur() { return (session && session.bundle.abrechnung) || TRIP.abrechnung || 'CHF'; }
  function chfPer(c) { return c === 'CHF' ? 1 : Number(session.bundle.kurse[c] ?? 0); }
  // Einheiten der Abrechnungswährung für 1 Einheit der Ausgabe. Eigener Kurs der Ausgabe (kurs in kursIn, sonst CHF) geht vor.
  function rateOf(k) {
    const b = baseCur();
    if (k.waehrung === b) return 1;
    const pb = chfPer(b) || 1;
    if (k.kurs != null && k.waehrung !== 'CHF' || k.kurs != null && k.kursIn) {
      const inC = k.kursIn || 'CHF';
      return inC === b ? Number(k.kurs) : Number(k.kurs) * chfPer(inC) / pb;
    }
    return chfPer(k.waehrung) / pb;
  }
  function toBase(k) { return Number(k.betrag || 0) * rateOf(k); }
  const fmtRate = x => (x > 0 ? String(Number(Number(x).toPrecision(6))) : '');
  /* Währungen: EZB-Referenzkurse (über die Frankfurter-API), nach weltweiter Verbreitung geordnet.
     In der Auswahl zuerst die Währungen dieser Reise (nach Anzahl Ausgaben), dann die häufigsten, dann alle übrigen. */
  const ECB_CUR = ['EUR', 'USD', 'GBP', 'CHF', 'JPY', 'CAD', 'AUD', 'CNY', 'SEK', 'NOK', 'DKK', 'PLN', 'CZK', 'HUF', 'TRY', 'HKD', 'SGD', 'NZD', 'KRW', 'INR', 'MXN', 'BRL', 'ZAR', 'THB', 'ILS', 'ISK', 'RON', 'BGN', 'IDR', 'MYR', 'PHP'];
  const TOP_CUR = 8;
  let curNames = null;
  function curName(c) {
    try { curNames = curNames || new Intl.DisplayNames(['de-CH', 'de'], { type: 'currency' }); return curNames.of(c); } catch (e) { return c; }
  }
  function curGroups() {
    const cnt = {};
    (session.bundle.kosten || []).forEach(k => { if (k.waehrung) cnt[k.waehrung] = (cnt[k.waehrung] || 0) + 1; });
    [baseCur(), DEFAULT_CUR].forEach(c => { if (!cnt[c]) cnt[c] = 0; });
    const pop = c => { const i = ECB_CUR.indexOf(c); return i < 0 ? 99 : i; };
    const reise = Object.keys(cnt).sort((a, b) => cnt[b] - cnt[a] || pop(a) - pop(b));
    const haeufig = ECB_CUR.slice(0, TOP_CUR).filter(c => !reise.includes(c));
    const rest = [...new Set([...ECB_CUR.slice(TOP_CUR), ...Object.keys(session.bundle.kurse)])].filter(c => !reise.includes(c) && !haeufig.includes(c))
      .sort((a, b) => curName(a).localeCompare(curName(b), 'de'));
    return { cnt, groups: [['Auf dieser Reise', reise], ['Häufig', haeufig], ['Alle Währungen', rest]] };
  }
  function curSelect(sel, onchange) {
    const { cnt, groups } = curGroups();
    const opt = c => `<option value="${c}" ${c === sel ? 'selected' : ''}>${c} · ${esc(curName(c))}${cnt[c] ? ` (${cnt[c]}×)` : ''}${ECB_CUR.includes(c) ? '' : ' · eigener Kurs'}</option>`;
    return `<select onchange="${onchange}" class="sp-select" style="max-width:62%;">${groups.filter(g => g[1].length).map(([l, cs]) => `<optgroup label="${l}">${cs.map(opt).join('')}</optgroup>`).join('')}</select>`;
  }
  // Kurs einer Währung bereitstellen: fehlt er, holt die EZB-Abfrage ihn dazu
  async function ensureRate(c) {
    if (c === 'CHF' || chfPer(c) > 0) return true;
    if (ECB_CUR.includes(c)) { await fetchRates({ want: [c], quiet: true }); if (chfPer(c) > 0) return true; }
    session.bundle.kurse[c] = session.bundle.kurse[c] || 0;
    showToast(`Für ${c} gibt es keinen EZB-Kurs. Bitte den Kurs von Hand eintragen.`);
    return false;
  }
  function isTransfer(k) { return k.typ === 'ausgleich'; }
  // Anteile einer Ausgabe in CHF je Person
  function sharesOf(k) {
    const tot = toBase(k);
    if (isTransfer(k)) return { [k.an]: tot };
    const t = k.teilen || {};
    const ps = Array.isArray(t.personen) && t.personen.length ? t.personen : members();
    const out = {};
    if (t.modus === 'betraege') {
      const rate = rateOf(k);
      ps.forEach(p => { out[p] = Number((t.werte || {})[p] || 0) * rate; });
      return out;
    }
    const w = ps.map(p => (t.modus === 'anteile' ? Math.max(0, Number((t.werte || {})[p] ?? 1)) : 1));
    const sum = w.reduce((a, b) => a + b, 0) || 1;
    ps.forEach((p, i) => { out[p] = tot * w[i] / sum; });
    return out;
  }
  function teilenText(k) {
    if (isTransfer(k)) return `an ${k.an}`;
    const t = k.teilen || {};
    const ps = Array.isArray(t.personen) && t.personen.length ? t.personen : members();
    const all = ps.length === members().length && members().every(p => ps.includes(p));
    if (t.modus === 'anteile') return ps.map(p => `${p} ${(t.werte || {})[p] ?? 1}×`).join(', ');
    if (t.modus === 'betraege') return ps.map(p => `${p} ${(t.werte || {})[p] || 0}`).join(', ');
    return all ? `alle ${ps.length}` : ps.join(', ');
  }
  function balances() {
    const bal = {}, paid = {}, owed = {};
    members().forEach(p => { bal[p] = 0; paid[p] = 0; owed[p] = 0; });
    session.bundle.kosten.forEach(k => {
      if (!k.bezahltVon || k.bezahltVon === 'Gemeinsam') return;
      const tot = toBase(k);
      bal[k.bezahltVon] = (bal[k.bezahltVon] || 0) + tot;
      if (!isTransfer(k)) paid[k.bezahltVon] = (paid[k.bezahltVon] || 0) + tot;
      Object.entries(sharesOf(k)).forEach(([p, v]) => {
        bal[p] = (bal[p] || 0) - v;
        if (!isTransfer(k)) owed[p] = (owed[p] || 0) + v;
      });
    });
    return { bal, paid, owed };
  }
  // Ausgleich mit möglichst wenigen Zahlungen (grösster Schuldner an grössten Gläubiger)
  function settlements(bal) {
    const cr = [], db = [];
    Object.entries(bal).forEach(([p, v]) => { const c = Math.sign(v) * Math.round(Math.abs(v) * 100 + 1e-6); if (c > 0) cr.push([p, c]); else if (c < 0) db.push([p, -c]); });
    const out = [];
    while (cr.length && db.length) {
      cr.sort((a, b) => b[1] - a[1]); db.sort((a, b) => b[1] - a[1]);
      const x = Math.min(cr[0][1], db[0][1]);
      if (x >= 1) out.push({ von: db[0][0], an: cr[0][0], chf: x / 100 });
      cr[0][1] -= x; db[0][1] -= x;
      if (!cr[0][1]) cr.shift();
      if (db.length && !db[0][1]) db.shift();
    }
    return out;
  }
  function stageLabel(id) {
    const s = STAGES.find(x => x.id === id);
    return s ? `${s.label} · ${s.date}` : '—';
  }
  function stageDate(id) {
    const s = STAGES.find(x => x.id === id);
    return s && typeof stageIso === 'function' ? stageIso(s) : '';
  }
  function catForArt(art) {
    if (['cafe', 'bar', 'divebar'].includes(art) && CATEGORIES.includes('Bar & Café')) return 'Bar & Café';
    if (art === 'station') return CATEGORIES.includes('Sonstiges') ? 'Sonstiges' : CATEGORIES[0];
    return CATEGORIES.find(c => /Essen/.test(c)) || CATEGORIES[0];
  }
  function costCoords(k) {
    if (Array.isArray(k.coords)) return { coords: k.coords, wo: k.ort || '' };
    const l = k.lokal && LOKALE.find(x => x.id === k.lokal);
    if (l && l.coords) return { coords: l.coords, wo: l.name };
    const st = k.hotel && typeof hotelStays === 'function' && hotelStays().find(x => x.id === k.hotel);
    if (st) return { coords: (st.info && st.info.coords) || st.coords, wo: st.info.name || st.ort };
    const s = STAGES.find(x => x.id === k.etappe);
    if (s && s.coords) return { coords: s.coords, wo: 'Etappenziel ' + s.title };
    return null;
  }
  function refreshCostPins() {
    if (typeof setCostPins !== 'function') return;
    setCostPins(session.bundle.kosten.filter(k => !isTransfer(k)).map(k => {
      const c = costCoords(k);
      if (!c) return null;
      return {
        id: 'k' + k.id, coords: c.coords, icon: '💶', cls: 'pin-food',
        badge: `${esc(k.kategorie)} · ${esc(stageLabel(k.etappe))}`,
        title: `${Number(k.betrag).toLocaleString('de-CH')} ${k.waehrung} · ${k.beschreibung || k.kategorie}`,
        sub: `${k.bezahltVon} bezahlt · ${teilenText(k)}${c.wo ? ' · ' + c.wo : ''}`,
        onclick: () => { ui.view = 'detail'; ui.id = k.id; openCosts(); }
      };
    }).filter(Boolean));
  }
  function costsMatching(f) {
    if (!session) return [];
    return session.bundle.kosten.filter(k => !isTransfer(k) && Object.entries(f).every(([key, v]) => (key === 'etappe' ? k.etappe : k[key]) === v));
  }
  function costBadge(f) {
    const list = costsMatching(f);
    if (!list.length) return '';
    const tot = list.reduce((a, k) => a + toBase(k), 0);
    return `<button onclick="AdminApp.openCosts()" class="w-full text-left text-[11px] px-3 py-2 rounded-xl" style="background:rgba(48,209,88,.12); color:#30D158;">💰 ${list.length} ${list.length === 1 ? 'Ausgabe' : 'Ausgaben'} · ${money(tot)} · ${esc([...new Set(list.map(k => k.bezahltVon))].join(', '))} bezahlt</button>`;
  }
  function stageCostsHtml(s) {
    if (!session) return '';
    const list = costsMatching({ etappe: s.id });
    const tot = list.reduce((a, k) => a + toBase(k), 0);
    const anreise = /Anreise|Rückreise/.test(s.kmLabel || '') ? CATEGORIES.find(c => /Anreise/.test(c)) : null;
    const pre = JSON.stringify({ etappe: s.id, ...(anreise ? { kategorie: anreise } : {}) }).replace(/"/g, '&quot;');
    return `
      <div class="space-y-2 pt-3" style="border-top:1px solid var(--hairline);">
        <div class="flex items-center justify-between gap-2">
          <div class="text-xs font-semibold">💰 Kosten des Tages${list.length ? ` · ${money(tot)}` : ''}</div>
          <button onclick="AdminApp.newCost(${pre})" class="text-[11px] font-semibold text-[#30D158] hover:underline">+ Ausgabe</button>
        </div>
        ${list.map(k => `
          <button onclick="AdminApp.editCost('${k.id}', true)" class="w-full text-left text-[11px] px-3 py-2 rounded-xl flex justify-between gap-2" style="background:var(--surface-elevated);">
            <span class="truncate">${esc(k.beschreibung || k.kategorie)} <span style="color:var(--text-muted);">· ${esc(k.bezahltVon)} · ${esc(teilenText(k))}</span></span>
            <span class="shrink-0" style="font-variant-numeric:tabular-nums;">${Number(k.betrag).toLocaleString('de-CH')} ${esc(k.waehrung)}</span>
          </button>`).join('')}
        <p class="text-[10px]" style="color:var(--text-muted);">Nur im Admin sichtbar, verschlüsselt gespeichert.</p>
      </div>`;
  }

  /* ---------------- Oberfläche Kosten: einfach wie eine Kostenteilungs-App ----------------
     Übersicht (Salden, Abrechnen, mehr) · Ausgaben (nach Datum) · «+» (Ausgabe, Zahlung, Person).
     Jede Änderung wird nach kurzer Pause automatisch verschlüsselt gespeichert. */
  let ui = { tab: 'uebersicht', view: null, id: null, picker: null, sheet: false, more: false, formMore: false };
  let form = null;
  let changeSeq = 0, savedSeq = 0, saveTimer = null, saving = false;
  const CUR_SYM = { CHF: 'CHF', EUR: '€', USD: '$', GBP: '£', CLP: 'CLP', ARS: 'ARS' };
  const todayIso = () => new Date().toISOString().slice(0, 10);
  function money(v, cur = baseCur()) {
    const dec = ['CLP', 'ARS'].includes(cur) ? 0 : 2;
    const n = Number(v) || 0;
    return `${n < 0 ? '−' : ''}${CUR_SYM[cur] || cur} ${Math.abs(n).toLocaleString('de-CH', { minimumFractionDigits: dec, maximumFractionDigits: dec })}`;
  }
  function initials(p) { const w = String(p).trim().split(/\s+/); return (w.length > 1 ? w[0][0] + w[w.length - 1][0] : String(p).slice(0, 2)).toUpperCase(); }
  function catIcon(c) {
    const m = [[/Ausgleich/, '➡️'], [/Essen/, '🍽️'], [/Bar|Café/, '☕'], [/Unterkunft/, '🛏️'], [/Anreise|Bahn/, '🚄'], [/Flug|Flüge/, '✈️'], [/Treibstoff/, '⛽'],
      [/Maut|Parkier/, '🛣️'], [/Fähre/, '⛴️'], [/Motorrad/, '🏍️'], [/Mietauto/, '🚗'], [/Eintritt|Park|Führung/, '🎟️'], [/Einkäufe/, '🛍️'], [/Service|Ausrüstung/, '🔧'], [/Versicherung/, '🛡️']];
    const f = m.find(([re]) => re.test(c || ''));
    return f ? f[1] : '🧺';
  }
  function guessCategory(title) {
    const t = String(title || '').toLowerCase();
    const rules = [
      [/bar\b|café|cafe|kaffee|absacker|apéro|apero|drink/, ['Bar & Café', 'Essen & Trinken']],
      [/bier|essen|mittag|abend|frühst|snack|wein|restaurant|pizza|asado|glace|nacht|zmittag|einkauf|super|lebensmittel|saufen|cerveza|empanada/, ['Essen & Trinken']],
      [/benzin|tank|nafta|combustible|sprit|fuel|ypf|copec|petrobras|axion/, ['Treibstoff']],
      [/hotel|hostal|hoster|lodge|unterkunft|camping|übernacht|zimmer|cabaña|cabana|refugio|airbnb/, ['Unterkunft']],
      [/fähre|faehre|ferry|barcaza|transbordador|peaje|maut|vignette|parkier|parking/, ['Fähren & Maut', 'Maut & Parkieren']],
      [/flug(?!hafen)|sitzpl|sitzreserv|gepäck|airline|latam|iberia|swiss/, ['Flüge', 'Anreise & Bahn']],
      [/tgv|zug|bahn|sbb|sncf/, ['Anreise & Bahn']],
      [/eintritt|ticket|entrada|museum|tour|park|führung/, ['Parks & Eintritte', 'Eintritte & Führungen']],
      [/reifen|service|werkstatt|kette|öl\b|ersatzteil|mechanik/, ['Service & Ausrüstung']],
      [/versicher|seguro/, ['Versicherung']],
      [/miete|rent|alquiler/, ['Motorradmiete', 'Mietauto']],
    ];
    for (const [re, cats] of rules) if (re.test(t)) { const c = cats.find(x => CATEGORIES.includes(x)); if (c) return c; }
    return CATEGORIES.includes('Sonstiges') ? 'Sonstiges' : CATEGORIES[CATEGORIES.length - 1];
  }
  function fmtDateLong(iso) {
    if (!iso) return 'Ohne Datum';
    const d = new Date(iso + 'T12:00:00');
    return d.toLocaleDateString('de-CH', { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric' });
  }

  function setDirty(v) {
    costsDirty = v;
    const d = $('costs-dirty');
    if (!d) return;
    d.textContent = saving ? 'speichert …' : v ? (session && session.bundle.token ? '● wird gespeichert' : '● nicht gespeichert (Token fehlt)') : '✓ gespeichert';
    d.style.color = v ? '#ff9f0a' : 'var(--text-muted)';
  }
  function markChanged() {
    changeSeq++;
    setDirty(true);
    refreshCostPins();
    if (typeof afterLokaleChange === 'function') afterLokaleChange(true);
    clearTimeout(saveTimer);
    saveTimer = setTimeout(autoSave, 1500);
  }
  const afterCostChange = () => { markChanged(); renderCosts(); };
  async function autoSave() {
    if (!session || !costsDirty) return;
    if (saving) { saveTimer = setTimeout(autoSave, 1500); return; }
    if (!session.bundle.token) { setDirty(true); return; }
    saving = true; setDirty(true);
    const seq = changeSeq;
    try {
      await saveBundle(`Kosten: ${session.bundle.kosten.length} Einträge (verschlüsselt)`);
      savedSeq = seq;
      saving = false;
      setDirty(changeSeq !== savedSeq);
      if (changeSeq !== savedSeq) saveTimer = setTimeout(autoSave, 1500);
    } catch (e) {
      saving = false; setDirty(true);
      showToast('Speichern fehlgeschlagen: ' + e.message);
    }
  }
  async function saveCosts() { clearTimeout(saveTimer); await autoSave(); }

  function go(patch) { Object.assign(ui, patch); renderCosts(); const sc = $('sp-scroll'); if (sc && patch.view !== undefined) sc.scrollTop = 0; }

  /* ---- Bausteine ---- */
  const row = (left, right = '', onclick = '', chevron = !!onclick) => `
    <${onclick ? 'button type="button"' : 'div'} ${onclick ? `onclick="${onclick}"` : ''} class="sp-row w-full text-left">
      <span class="min-w-0 truncate">${left}</span>
      <span class="flex items-center gap-2 shrink-0 font-semibold" style="font-variant-numeric:tabular-nums;">${right}${chevron ? '<span class="sp-chev">›</span>' : ''}</span>
    </${onclick ? 'button' : 'div'}>`;
  const card = inner => `<div class="sp-card">${inner}</div>`;
  const head = t => `<div class="sp-head">${t}</div>`;
  function topBar(left, right = '', title = '') {
    return `<div class="sp-top"><div>${left}</div><div class="sp-top-title">${title}</div><div class="flex justify-end">${right}</div></div>`;
  }
  const btnClose = `<button onclick="AdminApp.closeCosts()" class="sp-pill">Schliessen</button>`;
  const btnBack = (to = '{view:null,picker:null}') => `<button onclick='AdminApp.sp(${to})' class="sp-circle" aria-label="Zurück">‹</button>`;

  function renderCosts() {
    if (!session) return;
    const app = $('costs-app');
    if (!app) return;
    let html;
    if (ui.view === 'edit' && ui.picker) html = viewPicker();
    else if (ui.view === 'edit') html = viewEdit();
    else if (ui.view === 'detail') html = viewDetail();
    else if (ui.view === 'abrechnen') html = viewSettle();
    else if (ui.view === 'zusammenfassung') html = viewSummary();
    else if (ui.view === 'gesamt') html = viewTotals();
    else if (ui.view === 'person') html = viewPerson();
    else if (ui.view === 'csvimport' && csvRows) html = viewCsvImport();
    else html = viewMain();
    app.innerHTML = html;
    setDirty(costsDirty);
  }

  function viewMain() {
    const { bal } = balances();
    const mem = members();
    const list = [...session.bundle.kosten].sort((a, b) => String(b.datum).localeCompare(String(a.datum)) || 0);
    let body;
    if (ui.tab === 'ausgaben') {
      const groups = {};
      list.forEach(k => { (groups[k.datum || ''] = groups[k.datum || ''] || []).push(k); });
      body = Object.keys(groups).length ? Object.entries(groups).map(([d, ks]) => `
        ${head(fmtDateLong(d))}
        ${card(ks.map(k => `
          <button type="button" onclick="AdminApp.sp({view:'detail', id:'${k.id}'})" class="sp-row w-full text-left">
            <span class="flex items-center gap-3 min-w-0">
              <span class="text-lg">${catIcon(k.kategorie)}</span>
              <span class="min-w-0">
                <span class="block truncate">${esc(k.beschreibung || k.kategorie)}</span>
                <span class="block text-[13px] font-semibold truncate">${isTransfer(k) ? `${esc(k.bezahltVon)} → ${esc(k.an)}` : esc(k.bezahltVon === 'Gemeinsam' ? 'Gemeinsame Kasse' : k.bezahltVon)}</span>
              </span>
            </span>
            <span class="flex items-center gap-2 shrink-0 font-semibold" style="font-variant-numeric:tabular-nums;">${money(k.betrag, k.waehrung)}<span class="sp-chev">›</span></span>
          </button>`).join(''))}`).join('') : `<p class="text-center text-sm mt-16" style="color:var(--text-muted);">Noch keine Ausgaben.<br>Mit «+» die erste erfassen.</p>`;
    } else {
      const ausg = session.bundle.kosten.filter(k => !isTransfer(k));
      const total = ausg.reduce((s, k) => s + toBase(k), 0);
      body = `
        <h1 class="sp-h1">${esc(TRIP.title)}</h1>
        ${card(mem.map(p => row(esc(p), `<span style="color:${(bal[p] || 0) > 0.004 ? '#30D158' : (bal[p] || 0) < -0.004 ? '#ff453a' : 'inherit'};">${money(Math.abs(bal[p]) < 0.005 ? 0 : bal[p])}</span>`)).join('') || row('Noch keine Personen', '', "AdminApp.sp({view:'person'})"))}
        <div class="sp-card mt-3">
          <button type="button" onclick="AdminApp.sp({view:'abrechnen'})" class="sp-row sp-link w-full">Abrechnen</button>
          ${ui.more ? `<button type="button" onclick="AdminApp.sp({view:'zusammenfassung'})" class="sp-row sp-link w-full">Zusammenfassung</button>
            <button type="button" onclick="AdminApp.sp({view:'gesamt'})" class="sp-row sp-link w-full">Gesamtkosten · ${money(total)}</button>` : ''}
        </div>
        ${ui.more ? `
          ${head('Personen')}
          ${card(mem.map(p => row(esc(p), '', `AdminApp.sp({view:'person', id:${esc(JSON.stringify(p))}})`)).join('') + `<button type="button" onclick="AdminApp.sp({view:'person', id:null})" class="sp-row sp-link w-full">Person hinzufügen</button>`)}
          ${head('Abrechnung')}
          ${card(`<label class="sp-row"><span>Abrechnen in</span>${curSelect(baseCur(), 'AdminApp.setBase(this.value)')}</label>`)}
          <p class="text-[11px] px-4 mt-1" style="color:var(--text-muted);">Salden, Summen und Zahlungen in dieser Währung. Jede Ausgabe kann eine andere Währung haben.</p>
          ${head(`Wechselkurse (1 Einheit in ${baseCur()})` + (session.bundle.kurseStand ? ` · EZB ${esc(session.bundle.kurseStand)}` : ''))}
          ${card(curGroups().groups[0][1].concat(Object.keys(session.bundle.kurse), ['CHF']).filter((c, i, a) => a.indexOf(c) === i && c !== baseCur()).map(c => `
            <label class="sp-row"><span>${c} <span class="text-[12px]" style="color:var(--text-muted);">${esc(curName(c))}</span></span><input type="number" step="any" min="0" value="${fmtRate(chfPer(c) / (chfPer(baseCur()) || 1))}" onchange="AdminApp.setRate('${c}', this.value)" class="sp-input text-right" style="width:120px;" /></label>`).join('') +
            `<button type="button" onclick="AdminApp.fetchRates()" class="sp-row sp-link w-full">Kurse der EZB holen</button>`)}
          ${head('Daten')}
          ${card(`
            <button type="button" onclick="AdminApp.exportCsv()" class="sp-row sp-link w-full">Export als CSV</button>
            <button type="button" onclick="AdminApp.exportJson()" class="sp-row sp-link w-full">Export als JSON</button>
            <label class="sp-row sp-link w-full justify-center cursor-pointer">Import aus Splid (Excel-Zusammenfassung)<input type="file" accept=".xls,.xlsx" class="hidden" onchange="AdminApp.importSplid(this.files[0]); this.value='';" /></label>
            <label class="sp-row sp-link w-full justify-center cursor-pointer">Import Kostenliste (CSV)<input type="file" accept=".csv,text/csv" class="hidden" onchange="AdminApp.importCsv(this.files[0]); this.value='';" /></label>`)}
          <p class="text-[11px] text-center mt-3" style="color:var(--text-muted);">Alles nur im Admin sichtbar und verschlüsselt im Repo gespeichert.</p>
        ` : `<div class="flex justify-center mt-5"><button type="button" onclick="AdminApp.sp({more:true})" class="sp-chip">mehr</button></div>`}`;
    }
    return `
      ${topBar(btnClose, `<button onclick="AdminApp.exportCsv()" class="sp-circle" title="Export CSV" aria-label="Export">⇪</button>`, `<span id="costs-dirty" class="text-[11px]"></span>`)}
      <div id="sp-scroll" class="sp-scroll">${body}<div style="height:110px;"></div></div>
      <div class="sp-bottom">
        <div class="sp-tabs">
          <button onclick="AdminApp.sp({tab:'uebersicht'})" class="${ui.tab !== 'ausgaben' ? 'on' : ''}"><span>📈</span>Übersicht</button>
          <button onclick="AdminApp.sp({tab:'ausgaben'})" class="${ui.tab === 'ausgaben' ? 'on' : ''}"><span>🧾</span>Ausgaben</button>
        </div>
        <button onclick="AdminApp.sp({sheet:true})" class="sp-plus" aria-label="Neu">+</button>
      </div>
      ${ui.sheet ? `
        <div class="sp-dim" onclick="AdminApp.sp({sheet:false})"></div>
        <div class="sp-sheet">
          ${[['🧺', 'Neue Ausgabe', 'Jemand hat etwas bezahlt', "AdminApp.newCost({})"],
             ['➡️', 'Neue Zahlung', 'Jemand hat Geld erhalten', "AdminApp.newPayment()"],
             ['👤', 'Neue Person', 'Jemand, der sich beteiligt', "AdminApp.sp({sheet:false, view:'person', id:null})"]].map(([i, t, s, f]) => `
            <button type="button" onclick="${f}" class="sp-sheet-row"><span class="text-xl w-8 text-center">${i}</span><span class="text-left"><span class="block">${t}</span><span class="block text-[12px]" style="color:var(--text-muted);">${s}</span></span></button>`).join('')}
        </div>` : ''}`;
  }

  function personsLabel(f) {
    const n = (f.personen || []).length;
    return n === members().length ? `${n} ${n === 1 ? 'Person' : 'Personen'}` : (f.personen || []).join(', ') || 'niemand';
  }
  function kursInfo(f) {
    const r = Number(String(f.kursBase ?? '').replace(',', '.'));
    if (!(r > 0)) return 'Kein Kurs: bitte eintragen.';
    const amt = Number(String(f.betrag ?? '').replace(',', '.')) || 0;
    const src = f.kursEdited ? 'eigener Kurs' : (f.id && f.kursFest ? 'Kurs dieser Ausgabe' : !ECB_CUR.includes(f.waehrung) ? 'Kurs aus der Tabelle (kein EZB-Kurs)' : `EZB${session.bundle.kurseStand ? ' ' + session.bundle.kurseStand.split('-').reverse().join('.') : ''}`);
    return `${amt ? '≈ ' + money(amt * r) + ' · ' : ''}${src}. Der Kurs bleibt bei der Ausgabe gespeichert.`;
  }
  function viewEdit() {
    const f = form;
    const pay = f.typ === 'ausgleich';
    const stays = typeof hotelStays === 'function' ? hotelStays() : [];
    const sel = (key, opts, val) => `<select onchange="AdminApp.setForm('${key}', this.value)" class="sp-select">${opts.map(([v, l]) => `<option value="${esc(v)}" ${v === (val ?? '') ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
    const each = !pay && f.modus === 'gleich' && f.personen.length ? (Number(f.betrag) || 0) / f.personen.length : null;
    return `
      ${topBar(`<button onclick="AdminApp.cancelEdit()" class="sp-circle" aria-label="Abbrechen">✕</button>`, `<button onclick="AdminApp.saveForm()" class="sp-circle sp-ok" aria-label="Speichern">✓</button>`)}
      <div id="sp-scroll" class="sp-scroll">
        <div class="sp-card"><input id="sp-title" value="${esc(f.beschreibung || '')}" oninput="AdminApp.setForm('beschreibung', this.value, true)" placeholder="${pay ? 'Zahlung' : 'Titel'}" class="sp-title-in" /></div>
        <div class="sp-card mt-3">
          <label class="sp-row"><span>Betrag</span><span class="flex items-center gap-1 font-semibold"><span>${CUR_SYM[f.waehrung] || f.waehrung}</span><input id="sp-amount" inputmode="decimal" value="${f.betrag ?? ''}" oninput="AdminApp.setForm('betrag', this.value.replace(',', '.'), true)" onchange="AdminApp.sp({})" placeholder="0.00" class="sp-input text-right font-semibold" style="width:130px;" /></span></label>
          <label class="sp-row"><span>Währung</span>${curSelect(f.waehrung, 'AdminApp.setCurrency(this.value)')}</label>
          ${f.waehrung !== baseCur() ? `<label class="sp-row"><span>Kurs</span><span class="flex items-center gap-1 text-[13px]">1 ${esc(f.waehrung)} =<input id="sp-kurs" inputmode="decimal" value="${esc(f.kursBase ?? '')}" oninput="AdminApp.setKurs(this.value)" placeholder="Kurs" class="sp-input text-right" style="width:100px;" />${esc(baseCur())}</span></label>
          <p id="sp-kurs-info" class="text-[11px] px-4 py-1.5" style="color:var(--text-muted);">${kursInfo(f)}</p>` : ''}
          ${!pay ? `<label class="sp-row"><span>Mehrere Beträge</span><input type="checkbox" class="sp-switch" ${f.modus === 'betraege' ? 'checked' : ''} onchange="AdminApp.setForm('modus', this.checked ? 'betraege' : 'gleich')" /></label>` : ''}
        </div>
        <div class="sp-card mt-3">
          ${row('Von', esc(f.bezahltVon === 'Gemeinsam' ? 'Gemeinsame Kasse' : f.bezahltVon || 'wählen'), "AdminApp.sp({picker:'von'})")}
          ${pay ? row('An', esc(f.an || 'wählen'), "AdminApp.sp({picker:'an'})") : row('Für', esc(personsLabel(f)), "AdminApp.sp({picker:'fuer'})")}
        </div>
        ${each !== null && f.betrag ? `<p class="text-center text-[12px] mt-2" style="color:var(--text-muted);">Für jeden ${money(each, f.waehrung)}</p>` : ''}
        <div class="sp-card mt-3"><label class="sp-row"><span>Datum</span><input type="date" value="${esc(f.datum || '')}" onchange="AdminApp.setForm('datum', this.value)" class="sp-input text-right" style="width:160px;" /></label></div>
        ${!pay ? (ui.formMore ? `
          ${head('Mehr')}
          <div class="sp-card">
            <label class="sp-row"><span>Kategorie</span>${sel('kategorie', CATEGORIES.map(c => [c, c]), f.kategorie)}</label>
            <label class="sp-row"><span>Tag</span>${sel('etappe', [['', '—'], ...STAGES.map(s => [s.id, `${s.day} · ${s.date}`])], f.etappe)}</label>
            ${LOKALE.length ? `<label class="sp-row"><span>Lokal</span>${sel('lokal', [['', '—'], ...LOKALE.map(l => [l.id, l.name])], f.lokal)}</label>` : ''}
            ${stays.length ? `<label class="sp-row"><span>Hotel</span>${sel('hotel', [['', '—'], ...stays.map(s => [s.id, `${s.label} · ${s.info.name || s.ort}`])], f.hotel)}</label>` : ''}
            ${typeof ANREISE !== 'undefined' && ANREISE.length ? `<label class="sp-row"><span>Anreise</span>${sel('anreise', [['', '—'], ...ANREISE.map(a => [a.id, `${a.von} – ${a.nach || ''}`])], f.anreise)}</label>` : ''}
            <label class="sp-row"><span>Ort</span><input value="${esc(f.ort || '')}" oninput="AdminApp.setForm('ort', this.value, true)" placeholder="z. B. Saint-Malo" class="sp-input text-right" style="width:170px;" /></label>
            <label class="sp-row"><span>Position</span><span class="flex items-center gap-1"><input id="sp-coords" value="${esc(f.coordsText || '')}" oninput="AdminApp.setForm('coordsText', this.value, true)" placeholder="Breite, Länge" class="sp-input text-right" style="width:150px;" /><button type="button" onclick="AdminApp.hereCoords()" title="Aktueller Standort">📍</button></span></label>
          </div>` : `<div class="flex justify-center mt-5"><button type="button" onclick="AdminApp.sp({formMore:true})" class="sp-chip">mehr</button></div>`) : ''}
        ${f.id ? `<button type="button" onclick="AdminApp.deleteCost('${f.id}')" class="sp-card sp-row w-full justify-center mt-6" style="color:#ff453a;">Löschen</button>` : ''}
        <div style="height:40px;"></div>
      </div>`;
  }

  function viewPicker() {
    const f = form;
    const p = ui.picker;
    if (p === 'von' || p === 'an') {
      const opts = p === 'von' ? payers() : members().filter(x => x !== f.bezahltVon);
      return `
        ${topBar(btnBack("{picker:null}"), '', p === 'von' ? 'Von' : 'An')}
        <div id="sp-scroll" class="sp-scroll">${card(opts.map(x => `
          <button type="button" onclick="AdminApp.setForm('${p === 'von' ? 'bezahltVon' : 'an'}', ${esc(JSON.stringify(x))}); AdminApp.sp({picker:null})" class="sp-row w-full text-left">
            <span class="flex items-center gap-3"><span class="sp-avatar">${x === 'Gemeinsam' ? '∑' : esc(initials(x))}</span>${esc(x === 'Gemeinsam' ? 'Gemeinsame Kasse' : x)}</span>
            ${(p === 'von' ? f.bezahltVon : f.an) === x ? '<span class="text-[#30D158] font-bold">✓</span>' : ''}
          </button>`).join(''))}</div>`;
    }
    // Für: Personen antippen; Anteile oder Beträge
    const mem = members();
    const tot = Number(f.betrag) || 0;
    const sumW = f.personen.reduce((a, x) => a + (f.modus === 'anteile' ? Number(f.werte[x] ?? 1) : 1), 0) || 1;
    const sumB = f.personen.reduce((a, x) => a + (Number(f.werte[x]) || 0), 0);
    const line = x => {
      const on = f.personen.includes(x);
      const amt = !on ? 0 : f.modus === 'betraege' ? Number(f.werte[x]) || 0 : tot * (f.modus === 'anteile' ? Number(f.werte[x] ?? 1) : 1) / sumW;
      return `
        <div class="sp-row">
          <button type="button" onclick="AdminApp.togglePerson(${esc(JSON.stringify(x))})" class="flex items-center gap-3 min-w-0 text-left">
            <span class="sp-avatar ${on ? 'on' : ''}">${esc(initials(x))}</span><span class="truncate">${esc(x)}</span>
          </button>
          <span class="flex items-center gap-2 shrink-0">
            ${on && f.modus === 'anteile' ? `<button type="button" onclick="AdminApp.stepShare(${esc(JSON.stringify(x))}, -1)" class="sp-step">−</button><span class="w-6 text-center font-semibold">${f.werte[x] ?? 1}</span><button type="button" onclick="AdminApp.stepShare(${esc(JSON.stringify(x))}, 1)" class="sp-step">+</button>` : ''}
            ${on && f.modus === 'betraege' ? `<input inputmode="decimal" value="${f.werte[x] ?? ''}" placeholder="0.00" onchange="AdminApp.setShare(${esc(JSON.stringify(x))}, this.value)" class="sp-input text-right" style="width:100px;" />` : `<span class="text-[13px]" style="color:var(--text-muted); font-variant-numeric:tabular-nums;">${on ? money(amt, f.waehrung) : ''}</span>`}
          </span>
        </div>`;
    };
    return `
      ${topBar(btnBack("{picker:null}"), '', 'Für')}
      <div id="sp-scroll" class="sp-scroll">
        <div class="sp-seg">
          ${[['gleich', 'Gleich'], ['anteile', 'Anteile'], ['betraege', 'Beträge']].map(([m, l]) => `<button type="button" onclick="AdminApp.setForm('modus', '${m}')" class="${f.modus === m ? 'on' : ''}">${l}</button>`).join('')}
        </div>
        ${card(mem.map(line).join(''))}
        <div class="flex justify-center gap-2 mt-3">
          <button type="button" onclick="AdminApp.setForm('personen', ${esc(JSON.stringify(mem))})" class="sp-chip">Alle</button>
        </div>
        ${f.modus === 'betraege' ? `<p class="text-center text-[12px] mt-3" style="color:${Math.abs(sumB - tot) > 0.011 ? '#ff9f0a' : 'var(--text-muted)'};">Verteilt ${money(sumB, f.waehrung)} von ${money(tot, f.waehrung)}</p>` : ''}
        ${f.modus === 'gleich' && f.personen.length ? `<p class="text-center text-[12px] mt-3" style="color:var(--text-muted);">Für jeden ${money(tot / f.personen.length, f.waehrung)}</p>` : ''}
      </div>`;
  }

  function viewDetail() {
    const k = session.bundle.kosten.find(x => x.id === ui.id);
    if (!k) { ui.view = null; return viewMain(); }
    const sh = sharesOf(k);
    const st = STAGES.find(s => s.id === k.etappe);
    const l = k.lokal && LOKALE.find(x => x.id === k.lokal);
    const ho = k.hotel && typeof hotelStays === 'function' && hotelStays().find(x => x.id === k.hotel);
    const ar = k.anreise && typeof ANREISE !== 'undefined' && ANREISE.find(x => x.id === k.anreise);
    const c = costCoords(k);
    const rate = rateOf(k);
    return `
      ${topBar(btnBack(), `<button onclick="AdminApp.editCost('${k.id}')" class="sp-pill">Bearbeiten</button>`)}
      <div id="sp-scroll" class="sp-scroll">
        <div class="sp-card"><div class="sp-title-in">${esc(k.beschreibung || k.kategorie)}</div></div>
        <div class="sp-card mt-3">
          ${row('Betrag', money(k.betrag, k.waehrung))}
          ${k.waehrung !== baseCur() ? row('In ' + baseCur(), money(toBase(k)) + `<span class="text-[11px] font-normal" style="color:var(--text-muted);"> · Kurs ${Number(rate).toLocaleString('de-CH', { maximumSignificantDigits: 5 })}</span>`) : ''}
        </div>
        <div class="sp-card mt-3">
          ${row('Von', esc(k.bezahltVon === 'Gemeinsam' ? 'Gemeinsame Kasse' : k.bezahltVon))}
          ${isTransfer(k) ? row('An', esc(k.an)) : Object.entries(sh).map(([p, v]) => row(`<span style="color:var(--text-muted);">Für</span> ${esc(p)}`, money(v))).join('')}
        </div>
        ${head('Info')}
        <div class="sp-card">
          ${row('Datum', esc(k.datum ? k.datum.split('-').reverse().join('.') : '—'))}
          ${row('Kategorie', `${catIcon(k.kategorie)} ${esc(k.kategorie)}`)}
          ${st ? row('Tag', esc(`${st.day} · ${st.title}`)) : ''}
          ${l ? row('Lokal', esc(l.name)) : ''}
          ${ho ? row('Hotel', esc(ho.info.name || ho.ort)) : ''}
          ${ar ? row('Anreise', esc(`${ar.von} – ${ar.nach || ''}`)) : ''}
          ${c ? row('Ort', esc(k.ort || c.wo || 'Karte'), `AdminApp.showCostOnMap('${k.id}')`) : ''}
          ${k.status ? row('Status', esc(k.status)) : ''}
          ${k.notiz ? `<div class="sp-row" style="display:block;"><span class="block text-[12px]" style="color:var(--text-muted);">Notiz</span><span class="block text-[14px]">${esc(k.notiz)}</span></div>` : ''}
          ${k.quelle === 'splid' ? row('Quelle', 'Import aus Splid') : k.quelle === 'csv' ? row('Quelle', 'Import Kostenliste') : ''}
        </div>
      </div>`;
  }

  function viewSettle() {
    const plan = settlements(balances().bal);
    return `
      ${topBar(btnBack(), '', 'Abrechnen')}
      <div id="sp-scroll" class="sp-scroll">
        ${plan.length ? card(plan.map((z, i) => `
          <div class="sp-row">
            <span class="min-w-0"><span class="block font-semibold truncate">${esc(z.von)} → ${esc(z.an)}</span><span class="block text-[13px]" style="color:var(--text-muted);">${money(z.chf)}</span></span>
            <button type="button" onclick="AdminApp.settle(${i})" class="sp-pill sp-ok-pill">Bezahlt</button>
          </div>`).join('')) + `<p class="text-center text-[12px] mt-3" style="color:var(--text-muted);">So wenige Zahlungen wie möglich. «Bezahlt» bucht die Zahlung.</p>`
          : `<p class="text-center text-sm mt-16" style="color:var(--text-muted);">✓ Alles ausgeglichen.</p>`}
      </div>`;
  }

  function viewSummary() {
    const { bal, paid, owed } = balances();
    const byCat = {};
    session.bundle.kosten.filter(k => !isTransfer(k)).forEach(k => { byCat[k.kategorie] = (byCat[k.kategorie] || 0) + toBase(k); });
    return `
      ${topBar(btnBack(), '', 'Zusammenfassung')}
      <div id="sp-scroll" class="sp-scroll">
        ${members().map(p => `${head(esc(p))}${card(row('Bezahlt', money(paid[p] || 0)) + row('Anteil', money(owed[p] || 0)) + row('Saldo', `<span style="color:${(bal[p] || 0) > 0.004 ? '#30D158' : (bal[p] || 0) < -0.004 ? '#ff453a' : 'inherit'};">${money(Math.abs(bal[p]) < 0.005 ? 0 : bal[p])}</span>`))}`).join('')}
        ${head('Nach Kategorie')}
        ${card(Object.entries(byCat).sort((a, b) => b[1] - a[1]).map(([c, v]) => row(`${catIcon(c)} ${esc(c)}`, money(v))).join('') || row('Noch keine Ausgaben'))}
      </div>`;
  }

  function viewTotals() {
    const ausg = session.bundle.kosten.filter(k => !isTransfer(k));
    const total = ausg.reduce((s, k) => s + toBase(k), 0);
    const mem = members();
    const byStage = {};
    ausg.forEach(k => { const key = k.etappe || ''; byStage[key] = (byStage[key] || 0) + toBase(k); });
    const { owed } = balances();
    return `
      ${topBar(btnBack(), '', 'Gesamtkosten')}
      <div id="sp-scroll" class="sp-scroll">
        ${card(row('Summe', money(total)) + row('Pro Person', money(total / Math.max(1, mem.length))) + row('Pro km', money(total / TOTAL_KM)) + row('Pro Tag', money(total / TOTAL_DAYS)))}
        ${head('Kosten je Person')}
        ${card(mem.map(p => row(esc(p), money(owed[p] || 0))).join(''))}
        ${head('Nach Tag')}
        ${card(STAGES.filter(s => byStage[s.id]).map(s => row(esc(`${s.day} · ${s.title}`), money(byStage[s.id]), `AdminApp.closeCosts(); openStage(${STAGES.indexOf(s)})`)).join('') + (byStage[''] ? row('Ohne Tag (vor oder nach der Reise)', money(byStage[''])) : ''))}
      </div>`;
  }

  function viewPerson() {
    const name = ui.id;
    const used = name && session.bundle.kosten.some(k => k.bezahltVon === name || k.an === name || (k.teilen && (k.teilen.personen || []).includes(name)) || (!k.teilen && !isTransfer(k)));
    return `
      ${topBar(btnBack(), `<button onclick="AdminApp.savePerson()" class="sp-circle sp-ok" aria-label="Speichern">✓</button>`, name ? 'Person' : 'Neue Person')}
      <div id="sp-scroll" class="sp-scroll">
        <div class="sp-card"><input id="sp-person" value="${esc(name || '')}" placeholder="Name" class="sp-title-in" /></div>
        <p class="text-center text-[12px] mt-3" style="color:var(--text-muted);">Namen bleiben verschlüsselt. Umbenennen ändert alle Ausgaben dieser Person.</p>
        ${name ? `<button type="button" onclick="AdminApp.removePerson()" class="sp-card sp-row w-full justify-center mt-6" style="color:${used ? 'var(--text-muted)' : '#ff453a'};" ${used ? 'disabled' : ''}>${used ? 'Entfernen nicht möglich (an Ausgaben beteiligt)' : 'Entfernen'}</button>` : ''}
      </div>`;
  }

  /* ---- Formular ---- */
  function formFrom(k) {
    const t = k.teilen || {};
    return {
      ...k,
      typ: k.typ === 'ausgleich' ? 'ausgleich' : 'ausgabe',
      personen: Array.isArray(t.personen) && t.personen.length ? [...t.personen] : members(),
      modus: t.modus || 'gleich',
      werte: { ...(t.werte || {}) },
      coordsText: Array.isArray(k.coords) ? `${k.coords[1]}, ${k.coords[0]}` : '',
      kursBase: k.waehrung && k.waehrung !== baseCur() ? fmtRate(rateOf(k)) : '',
      kursFest: k.kurs != null, kursEdited: false
    };
  }
  function openCosts() {
    if (!requireSession()) return;
    $('modal-costs').classList.remove('hidden');
    renderCosts();
    // EZB-Kurse einmal am Tag still nachladen
    if (!session.ratesFetched) { session.ratesFetched = true; fetchRates({ quiet: true, onlyIfNew: true }); }
  }
  function newCost(pre = {}) {
    if (!requireSession()) return;
    const d = { ...pre };
    if (d.lokal) {
      const l = LOKALE.find(x => x.id === d.lokal);
      if (l) {
        d.etappe = d.etappe || l.stage;
        d.beschreibung = d.beschreibung || `${(LOKAL_ARTEN[l.art] || {}).label || ''} ${l.name}`.trim();
        d.kategorie = d.kategorie || catForArt(l.art);
        d.ort = d.ort || l.ort || '';
      }
    }
    if (d.anreise && typeof ANREISE !== 'undefined') {
      const l = ANREISE.find(x => x.id === d.anreise);
      if (l) {
        d.etappe = d.etappe || l.stage || '';
        d.datum = d.datum || l.datum;
        d.beschreibung = d.beschreibung || `${l.nummer || (ANREISE_ARTEN[l.art] || {}).label || ''} ${l.von}${l.nach && l.nach !== l.von ? '–' + l.nach : ''}`.trim();
        d.kategorie = d.kategorie || (l.art === 'flug' && CATEGORIES.find(c => /Flug|Flüge/.test(c))) || (l.art === 'mietauto' && CATEGORIES.find(c => /Mietauto|miete/.test(c))) || CATEGORIES.find(c => /Anreise/.test(c)) || CATEGORIES[0];
      }
    }
    if (d.kategorie && !CATEGORIES.includes(d.kategorie)) d.kategorie = CATEGORIES.find(c => c.startsWith(d.kategorie.slice(0, 4))) || CATEGORIES[0];
    const anyPre = Object.keys(pre).length > 0;
    form = formFrom({ waehrung: DEFAULT_CUR, bezahltVon: members()[0] || 'Gemeinsam', datum: d.datum || stageDate(d.etappe) || todayIso(), kategorie: CATEGORIES[0], ...d });
    form.id = null;
    $('modal-costs').classList.remove('hidden');
    go({ sheet: false, view: 'edit', picker: null, formMore: anyPre });
    if (form.waehrung !== baseCur() && !(chfPer(form.waehrung) > 0)) ensureRate(form.waehrung).then(() => { if (form && !form.kursEdited) { form.kursBase = fmtRate(rateOf({ waehrung: form.waehrung })); renderCosts(); } });
    setTimeout(() => { if (!form) return; const el = $(form.beschreibung ? 'sp-amount' : 'sp-title'); if (el) el.focus(); }, 80);
  }
  function newPayment() {
    const plan = settlements(balances().bal);
    const z = plan[0];
    form = formFrom({ typ: 'ausgleich', kategorie: 'Ausgleich', waehrung: baseCur(), datum: todayIso(),
      bezahltVon: z ? z.von : members()[0], an: z ? z.an : members()[1], betrag: z ? z.chf : '' });
    form.id = null;
    go({ sheet: false, view: 'edit', picker: null });
  }
  function saveForm() {
    const f = form;
    const betrag = Number(String(f.betrag ?? '').replace(',', '.'));
    if (!(betrag > 0)) return showToast('Bitte einen Betrag eingeben.');
    if (!f.bezahltVon) return showToast('Bitte wählen, wer bezahlt hat.');
    const coords = parseCoords(f.coordsText);
    if (coords === undefined) return showToast('Position nicht erkannt: «Breite, Länge» oder einen Karten-Link eintragen.');
    const entry = {
      id: f.id || uid(), datum: f.datum || todayIso(), etappe: f.etappe || '', kategorie: f.kategorie || CATEGORIES[0],
      beschreibung: String(f.beschreibung || '').trim(), betrag, waehrung: f.waehrung, bezahltVon: f.bezahltVon
    };
    const old = f.id && session.bundle.kosten.find(x => x.id === f.id);
    // Kurs bei der Ausgabe festhalten: eigener Kurs, sonst der bisherige, sonst der aktuelle Tabellenkurs (CHF pro Einheit)
    const base = baseCur(), kb = Number(String(f.kursBase ?? '').replace(',', '.'));
    if (f.waehrung !== base) {
      if (f.kursEdited && kb > 0) { entry.kurs = kb; if (base !== 'CHF') entry.kursIn = base; }
      else if (old && old.kurs != null && old.waehrung === f.waehrung) { entry.kurs = old.kurs; if (old.kursIn) entry.kursIn = old.kursIn; }
      else if (f.waehrung !== 'CHF' && chfPer(f.waehrung) > 0) entry.kurs = chfPer(f.waehrung);
      else if (f.waehrung !== 'CHF') return showToast(`Für ${f.waehrung} fehlt der Kurs.`);
    }
    if (old) ['quelle', 'notiz', 'status'].forEach(x => { if (old[x]) entry[x] = old[x]; });
    if (f.typ === 'ausgleich') {
      if (!f.an || f.an === f.bezahltVon) return showToast('Bitte wählen, wer das Geld erhalten hat.');
      Object.assign(entry, { typ: 'ausgleich', an: f.an, kategorie: 'Ausgleich', beschreibung: entry.beschreibung || `Zahlung ${f.bezahltVon} an ${f.an}` });
    } else {
      if (!f.personen.length) return showToast('Mindestens eine Person bei «Für» wählen.');
      const teilen = { modus: f.modus, personen: [...f.personen] };
      if (f.modus !== 'gleich') {
        teilen.werte = {};
        f.personen.forEach(p => { teilen.werte[p] = Number(f.werte[p] ?? (f.modus === 'anteile' ? 1 : 0)) || 0; });
        if (f.modus === 'betraege') {
          const sum = Object.values(teilen.werte).reduce((a, v) => a + v, 0);
          if (Math.abs(sum - betrag) > 0.011) return showToast(`Die Beträge ergeben ${money(sum, f.waehrung)}, die Ausgabe ${money(betrag, f.waehrung)}.`);
        }
      }
      if (!(f.modus === 'gleich' && f.personen.length === members().length)) entry.teilen = teilen;
      if (!entry.beschreibung) entry.beschreibung = entry.kategorie;
      ['lokal', 'hotel', 'anreise'].forEach(x => { if (f[x]) entry[x] = f[x]; });
      if (String(f.ort || '').trim()) entry.ort = String(f.ort).trim();
      if (coords) entry.coords = coords;
    }
    const b = session.bundle;
    if (f.id) b.kosten = b.kosten.map(k => (k.id === f.id ? entry : k)); else b.kosten.push(entry);
    form = null;
    markChanged();
    go({ view: f.id ? 'detail' : null, id: entry.id, picker: null, tab: f.id ? ui.tab : (entry.typ === 'ausgleich' ? 'uebersicht' : 'ausgaben') });
  }
  function closeCosts() {
    $('modal-costs').classList.add('hidden');
    ui.view = null; ui.picker = null; ui.sheet = false; form = null;
    if (costsDirty) { clearTimeout(saveTimer); autoSave(); }
  }

  /* ---- Import einer Kostenliste als CSV ----
     Spalten: Kategorie, Position, Anbieter / Ort, Zeitraum / Datum, Beleg / Referenz, Betrag, Währung, Personen, Status, Bemerkungen.
     Vorschau mit Auswahl; Zeilen «zu prüfen», «Guthaben», «erlassen», «nicht belegt» oder Betrag 0 sind abgewählt. */
  let csvRows = null;
  let csvOpt = { person: null, payer: null };
  function parseCsv(text) {
    const rows = []; let row = [], cur = '', q = false;
    text = text.replace(/^\ufeff/, '');
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (q) { if (ch === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
      else if (ch === '"') q = true;
      else if (ch === ',' || ch === ';') { row.push(cur); cur = ''; }
      else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(cur); rows.push(row); row = []; cur = ''; }
      else cur += ch;
    }
    if (cur || row.length) { row.push(cur); rows.push(row); }
    return rows.filter(r => r.some(x => String(x).trim()));
  }
  function csvDate(txt) {
    const t = String(txt || '');
    const yr = (t.match(/\b(20\d{2})\b/) || [])[1] || String(TRIP.year);
    const m = t.match(/(\d{1,2})\.(\d{1,2})\.(\d{4})?/);
    return m ? `${m[3] || yr}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : '';
  }
  function csvCategory(cat, pos) {
    const c = String(cat || '').toLowerCase();
    const pick = (...names) => names.find(n => CATEGORIES.includes(n));
    if (/motorrad|tour/.test(c)) return pick('Motorradmiete', 'Mietauto') || guessCategory(pos);
    if (/versicher/.test(c)) return pick('Versicherung') || guessCategory(pos);
    if (/flug|flüge/.test(c)) return pick('Flüge', 'Anreise & Bahn') || guessCategory(pos);
    if (/bahn|zug|anreise/.test(c)) return pick('Anreise & Bahn', 'Flüge') || guessCategory(pos);
    if (/hotel|unterkunft/.test(c)) return pick('Unterkunft') || guessCategory(pos);
    if (/essen|restaurant/.test(c)) return pick('Essen & Trinken') || guessCategory(pos);
    return guessCategory(pos) || pick('Sonstiges');
  }
  async function importCsv(file) {
    if (!file || !requireSession()) return;
    try {
      const rows = parseCsv(await file.text());
      const h = rows[0].map(x => x.trim().toLowerCase());
      const col = re => h.findIndex(x => re.test(x));
      const C = { kat: col(/^kategorie/), pos: col(/^position|titel|beschreibung/), ort: col(/anbieter|ort/), dat: col(/zeitraum|datum/), beleg: col(/beleg|referenz/),
        betrag: col(/^betrag/), cur: col(/währung|waehrung|currency/), pers: col(/^personen/), status: col(/^status/), bem: col(/bemerk|notiz/) };
      if (C.betrag < 0 || C.pos < 0) throw new Error('Spalten «Position» und «Betrag» fehlen.');
      const stays = typeof hotelStays === 'function' ? hotelStays() : [];
      csvRows = rows.slice(1).map((r, n) => {
        const g = k => (C[k] >= 0 ? String(r[C[k]] || '').trim() : '');
        const betrag = Number(g('betrag').replace(/'/g, '').replace(',', '.'));
        const status = g('status');
        const pos = g('pos'), ort = g('ort'), kat = g('kat');
        const datum = csvDate(g('dat'));
        const kategorie = csvCategory(kat, pos);
        const st = STAGES.find(s => stageIso(s) === datum);
        // Hotel der Reise über den Namen finden
        const hs = /hotel|unterkunft/i.test(kat) && stays.find(s => s.info.name && (pos.toLowerCase().includes(s.info.name.toLowerCase()) || s.info.name.toLowerCase().split(/\s+/).filter(w => w.length > 4).some(w => pos.toLowerCase().includes(w))));
        const fl = /flug|flüge/i.test(kat) && typeof ANREISE !== 'undefined' && ANREISE.find(a => a.art === 'flug');
        const off = /prüf|guthaben|erlassen|nicht belegt|hinweis/i.test(status + ' ' + kat) || !(betrag > 0);
        return { n, on: !off, kat, pos, ort, datum, beleg: g('beleg'), betrag, waehrung: (g('cur') || 'CHF').toUpperCase(), personen: Number(g('pers')) || 1,
          status, bem: g('bem'), kategorie, etappe: hs ? hs.stages[0] : st ? st.id : '', hotel: hs ? hs.id : '', anreise: fl ? fl.id : '',
          fuer: (Number(g('pers')) || 1) > 1 ? 'alle' : 'person' };
      }).filter(x => x.pos);
      // Mögliche Doppelungen mit bestehenden Ausgaben (z. B. aus Splid): gleiches Stichwort, Datum ±3 Tage
      const stop = ['hotel', 'lodge', 'nacht', 'nächte', 'nächten', 'inklusive', 'frühstück', 'zimmer', 'bungalow', 'gebucht'];
      csvRows.forEach(r => {
        const words = r.pos.split('(')[0].toLowerCase().split(/[^a-zäöüéèáíóúñ]+/).filter(w => w.length > 4 && !stop.includes(w));
        const dup = session.bundle.kosten.find(k => k.quelle !== 'csv' && !isTransfer(k) && words.some(w => String(k.beschreibung || '').toLowerCase().includes(w)) &&
          (!r.datum || !k.datum || Math.abs(Date.parse(k.datum) - Date.parse(r.datum)) <= 3 * 864e5));
        if (dup) { r.on = false; r.dup = `${dup.beschreibung} · ${money(dup.betrag, dup.waehrung)} · ${dup.bezahltVon} · ${dup.datum.split('-').reverse().join('.')}`; }
      });
      csvOpt = { person: csvOpt.person || members()[0], payer: csvOpt.payer || members()[0] };
      go({ view: 'csvimport' });
    } catch (e) { showToast('Import fehlgeschlagen: ' + e.message); }
  }
  function viewCsvImport() {
    const mem = members();
    const sel = (key, val) => `<select onchange="AdminApp.csvSet('${key}', this.value)" class="sp-select">${mem.map(p => `<option ${p === val ? 'selected' : ''}>${esc(p)}</option>`).join('')}</select>`;
    const n = csvRows.filter(r => r.on).length;
    const sum = csvRows.filter(r => r.on).reduce((a, r) => a + toBase({ betrag: r.betrag, waehrung: r.waehrung }), 0);
    return `
      ${topBar(`<button onclick="AdminApp.sp({view:null})" class="sp-circle" aria-label="Abbrechen">✕</button>`, `<button onclick="AdminApp.csvApply()" class="sp-circle sp-ok" aria-label="Übernehmen">✓</button>`, 'Kostenliste')}
      <div id="sp-scroll" class="sp-scroll">
        <div class="sp-card">
          <label class="sp-row"><span>Persönliche Kosten von</span>${sel('person', csvOpt.person)}</label>
          <label class="sp-row"><span>Gemeinsame bezahlt von</span>${sel('payer', csvOpt.payer)}</label>
        </div>
        <p class="text-center text-[12px] mt-2" style="color:var(--text-muted);">${n} von ${csvRows.length} Zeilen · rund ${money(sum)} · ein erneuter Import ersetzt den vorherigen</p>
        ${head('Zeilen')}
        ${card(csvRows.map(r => `
          <div class="sp-row" style="align-items:flex-start;">
            <label class="flex items-start gap-3 min-w-0 cursor-pointer">
              <input type="checkbox" ${r.on ? 'checked' : ''} onchange="AdminApp.csvRow(${r.n}, 'on', this.checked)" class="mt-1" />
              <span class="min-w-0">
                <span class="block text-[14px] leading-snug">${catIcon(r.kategorie)} ${esc(r.pos)}</span>
                <span class="block text-[11px]" style="color:var(--text-muted);">${esc([r.ort, r.datum ? r.datum.split('-').reverse().join('.') : '', r.status].filter(Boolean).join(' · '))}</span>
                ${r.bem ? `<span class="block text-[11px]" style="color:var(--text-muted);">${esc(r.bem)}</span>` : ''}
                ${r.dup ? `<span class="block text-[11px]" style="color:#ff9f0a;">⚠︎ Vielleicht schon erfasst: ${esc(r.dup)}</span>` : ''}
                <span class="flex gap-1 mt-1">
                  ${[['person', 'nur ' + csvOpt.person], ['alle', `alle ${mem.length}`]].map(([v, l]) => `<button type="button" onclick="AdminApp.csvRow(${r.n}, 'fuer', '${v}')" class="text-[11px] px-2 py-0.5 rounded-full ${r.fuer === v ? 'bg-[#0A84FF] text-white' : ''}" style="${r.fuer === v ? '' : 'background:rgba(127,127,127,.18);'}">${esc(l)}</button>`).join('')}
                  ${r.personen > 1 && r.personen !== mem.length ? `<span class="text-[10px] self-center" style="color:#ff9f0a;">Liste: ${r.personen} Personen</span>` : ''}
                </span>
              </span>
            </label>
            <span class="shrink-0 font-semibold text-[13px]" style="font-variant-numeric:tabular-nums;">${money(r.betrag, r.waehrung)}</span>
          </div>`).join(''))}
      </div>`;
  }
  function csvApply() {
    const rows = csvRows.filter(r => r.on);
    if (!rows.length) return showToast('Keine Zeile gewählt.');
    const mem = members();
    const list = rows.map(r => {
      const own = r.fuer === 'person';
      const e = { id: uid(), quelle: 'csv', datum: r.datum || todayIso(), etappe: r.etappe, kategorie: r.kategorie, beschreibung: r.pos,
        betrag: r.betrag, waehrung: r.waehrung, bezahltVon: own ? csvOpt.person : csvOpt.payer };
      if (own) e.teilen = { modus: 'gleich', personen: [csvOpt.person] };
      if (r.ort) e.ort = r.ort;
      if (r.hotel) e.hotel = r.hotel;
      if (r.anreise) e.anreise = r.anreise;
      const notiz = [r.beleg, r.bem].filter(Boolean).join(' · ');
      if (notiz) e.notiz = notiz;
      if (r.status) e.status = r.status;
      return e;
    });
    if (!session.bundle.kurse) session.bundle.kurse = {};
    rows.forEach(r => { if (r.waehrung !== 'CHF' && session.bundle.kurse[r.waehrung] == null) session.bundle.kurse[r.waehrung] = 0; });
    session.bundle.kosten = [...session.bundle.kosten.filter(k => k.quelle !== 'csv'), ...list];
    csvRows = null;
    markChanged();
    const missing = Object.entries(session.bundle.kurse).filter(([c, v]) => c !== 'CHF' && !(v > 0)).map(([c]) => c);
    go({ view: null, tab: 'ausgaben' });
    showToast(`${list.length} Kosten übernommen.${missing.length ? ' Kurs fehlt für ' + missing.join(', ') + '.' : ''}`);
  }

  /* ---- Import der Excel-Zusammenfassung aus Splid ----
     Blatt «Zusammenfassung»: Titel, Betrag, Währung, Von, Datum, Erstellt am, je Person zwei Spalten in CHF
     (bezahlt, Anteil negativ). Der Kurs pro Ausgabe wird aus der CHF-Spalte übernommen, damit die Salden genau stimmen. */
  function loadSheetJs() {
    if (window.XLSX) return Promise.resolve();
    return new Promise((res, rej) => {
      const s = document.createElement('script');
      s.src = 'https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js';
      s.onload = res; s.onerror = () => rej(new Error('Excel-Leser nicht ladbar'));
      document.head.appendChild(s);
    });
  }
  function parseSplidDate(v) {
    if (v instanceof Date) return v.toISOString().slice(0, 10);
    const m = String(v || '').match(/(\d{1,2})\.(\d{1,2})\.(\d{2,4})/);
    if (!m) return '';
    const y = m[3].length === 2 ? '20' + m[3] : m[3];
    return `${y}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  }
  async function importSplid(file) {
    if (!file || !requireSession()) return;
    try {
      await loadSheetJs();
      const wb = XLSX.read(await file.arrayBuffer(), { type: 'array' });
      const ws = wb.Sheets['Zusammenfassung'] || wb.Sheets[wb.SheetNames[0]];
      const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: '' });
      const hi = rows.findIndex(r => r[0] === 'Titel' && r[1] === 'Betrag');
      if (hi < 0) throw new Error('Kein Splid-Export: Spalte «Titel» nicht gefunden.');
      const hdr = rows[hi];
      const names = [];
      for (let c = 6; c < hdr.length; c += 2) if (hdr[c]) names.push(hdr[c]);
      // Namen auf vorhandene Mitreisende abbilden (gleicher Vorname), sonst ganzer Name
      const mem = members();
      const map = {};
      names.forEach(n => { const first = String(n).split(/\s+/)[0]; map[n] = mem.find(m => m === n) || mem.find(m => m.toLowerCase() === first.toLowerCase()) || n; });
      const list = [];
      const isNum = v => typeof v === 'number' && isFinite(v);
      for (let r = hi + 1; r < rows.length; r++) {
        const v = rows[r];
        if (!isNum(v[1]) || !v[3]) continue;
        const chfPaid = names.map((n, i) => v[6 + 2 * i]).find(isNum);
        const shares = {};
        names.forEach((n, i) => { const s = v[7 + 2 * i]; if (isNum(s) && Math.abs(s) > 1e-9) shares[map[n]] = -s; });
        const ps = Object.keys(shares);
        if (!ps.length) continue;
        const tot = isNum(chfPaid) ? chfPaid : ps.reduce((a, p) => a + shares[p], 0);
        const datum = parseSplidDate(v[4]) || parseSplidDate(v[5]);
        const st = STAGES.find(s => typeof stageIso === 'function' && stageIso(s) === datum);
        const title = v[0] && v[0] !== '–' ? String(v[0]) : '';
        const cur = String(v[2] || 'CHF');
        const entry = { id: uid(), quelle: 'splid', datum, etappe: st ? st.id : '', kategorie: guessCategory(title), beschreibung: title || 'Ausgabe',
          betrag: Number(v[1]), waehrung: cur, bezahltVon: map[v[3]] || v[3] };
        if (cur !== 'CHF') entry.kurs = tot / Number(v[1]);
        const vals = ps.map(p => shares[p]);
        const equal = vals.every(x => Math.abs(x - vals[0]) < 0.01);
        const allMem = names.length === ps.length;
        if (!equal) entry.teilen = { modus: 'betraege', personen: ps, werte: Object.fromEntries(ps.map(p => [p, Math.round(shares[p] / (entry.kurs || 1) * 100) / 100])) };
        else if (!allMem) entry.teilen = { modus: 'gleich', personen: ps };
        list.push(entry);
      }
      if (!list.length) throw new Error('Keine Ausgaben gefunden.');
      // Vorschau mit Salden aus der Datei
      const bal = {};
      list.forEach(k => { const t = k.waehrung === 'CHF' ? k.betrag : k.betrag * k.kurs; bal[k.bezahltVon] = (bal[k.bezahltVon] || 0) + t; });
      for (let r = hi + 1; r < rows.length; r++) {
        const v = rows[r];
        if (!isNum(v[1])) continue;
        names.forEach((n, i) => { const s = v[7 + 2 * i]; if (isNum(s)) bal[map[n]] = (bal[map[n]] || 0) + s; });
      }
      const total = list.reduce((a, k) => a + (k.waehrung === 'CHF' ? k.betrag : k.betrag * k.kurs), 0);
      const prev = session.bundle.kosten.filter(k => k.quelle === 'splid').length;
      const msg = `${list.length} Ausgaben aus Splid, Summe ${money(total, 'CHF')}.\n\nSalden:\n${Object.entries(bal).map(([p, x]) => `${p}: ${money(x, 'CHF')}`).join('\n')}\n\n` +
        `Personen: ${names.map(n => map[n] === n ? n : `${n} → ${map[n]}`).join(', ')}` + (prev ? `\n\nDie ${prev} Ausgaben des letzten Splid-Imports werden ersetzt.` : '') + '\n\nÜbernehmen?';
      if (!confirm(msg)) return;
      const newMem = [...new Set([...mem, ...names.map(n => map[n])])];
      session.bundle.personen = newMem;
      session.bundle.kosten = [...session.bundle.kosten.filter(k => k.quelle !== 'splid'), ...list];
      // Kurse aus dem Blatt «Währungen» als Standard für neue Ausgaben
      const wsC = wb.Sheets['Währungen'];
      if (wsC) XLSX.utils.sheet_to_json(wsC, { header: 1, defval: '' }).forEach(r => {
        const code = String(r[1] || '').replace(/[()]/g, ''), m = String(r[4] || '').match(/([\d.]+)/);
        if (/^[A-Z]{3}$/.test(code) && m && code !== 'CHF') session.bundle.kurse[code] = Number(m[1]);
      });
      markChanged();
      go({ view: null, tab: 'uebersicht', more: false });
      showToast(`${list.length} Ausgaben übernommen.`);
    } catch (e) { showToast('Import fehlgeschlagen: ' + e.message); }
  }

  function exportCsv() {
    if (!requireSession()) return;
    const q = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const mem = members();
    const rows = [['Datum', 'Etappe', 'Kategorie', 'Beschreibung', 'Betrag', 'Währung', baseCur(), 'Bezahlt von', 'Aufteilung', ...mem.map(p => 'Anteil ' + p + ' ' + baseCur()), 'Lokal', 'Ort', 'Breite', 'Länge']]
      .concat(session.bundle.kosten.map(k => {
        const sh = sharesOf(k), c = costCoords(k) || {};
        const l = k.lokal && LOKALE.find(x => x.id === k.lokal);
        return [k.datum, k.etappe, k.kategorie, k.beschreibung, k.betrag, k.waehrung, toBase(k).toFixed(2), k.bezahltVon, teilenText(k),
          ...mem.map(p => (sh[p] || 0).toFixed(2)), l ? l.name : '', k.ort || c.wo || '', c.coords ? c.coords[1] : '', c.coords ? c.coords[0] : ''];
      }));
    const blob = new Blob(['\ufeff' + rows.map(r => r.map(q).join(';')).join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `Kosten_${TRIP.id}_${TRIP.year}.csv`;
    a.click();
  }

  // Austauschformat nach dem Muster des Spliit-Exports (participants, expenses mit paidBy/paidFor/splitMode),
  // ergänzt um Ort und Bezug (Etappe, Lokal, Hotel)
  function exportJson() {
    if (!requireSession()) return;
    const mode = { gleich: 'EVENLY', anteile: 'BY_SHARES', betraege: 'BY_AMOUNT' };
    const out = {
      name: `${TRIP.title} ${TRIP.subtitle || ''}`.trim(), currency: baseCur(), exportiert: new Date().toISOString(),
      participants: members().map(p => ({ name: p })),
      expenses: session.bundle.kosten.map(k => {
        const t = k.teilen || {}, sh = sharesOf(k), c = costCoords(k);
        return {
          title: k.beschreibung || k.kategorie, expenseDate: k.datum, category: k.kategorie,
          isReimbursement: isTransfer(k), paidBy: k.bezahltVon,
          originalAmount: Number(k.betrag), originalCurrency: k.waehrung, conversionRate: rateOf(k),
          amount: Math.round(toBase(k) * 100) / 100,
          splitMode: isTransfer(k) ? 'BY_AMOUNT' : (mode[t.modus] || 'EVENLY'),
          paidFor: Object.entries(sh).map(([p, v]) => ({ participant: p, amount: Math.round(v * 100) / 100, ...(t.werte && t.werte[p] != null ? { shares: t.werte[p] } : {}) })),
          bezug: { etappe: k.etappe || null, lokal: k.lokal || null, hotel: k.hotel || null, anreise: k.anreise || null },
          ort: c ? { name: k.ort || c.wo || '', coords: c.coords } : null
        };
      })
    };
    const blob = new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `Kosten_${TRIP.id}_${TRIP.year}.json`;
    a.click();
  }
  // Tageskurse der EZB über die Frankfurter-API (frei, CORS). Nicht abgedeckte Währungen (z. B. CLP, ARS) bleiben unverändert.
  async function fetchRates(opts = {}) {
    const want = Array.isArray(opts.want) ? opts.want : [];
    try {
      const r = await fetch('https://api.frankfurter.dev/v1/latest?base=CHF');
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      const k = session.bundle.kurse, done = [], skip = [];
      [...new Set([...Object.keys(k), ...want, baseCur()])].forEach(c => {
        if (c === 'CHF') return;
        if (j.rates && j.rates[c]) { k[c] = Math.round(1 / j.rates[c] * 1e6) / 1e6; done.push(c); } else skip.push(c);
      });
      if (opts.onlyIfNew && j.date === session.bundle.kurseStand && !want.length) return;
      session.bundle.kurseStand = j.date;
      setDirty(true); afterCostChange();
      if (opts.quiet) return;
      showToast(`Kurse vom ${j.date}: ${done.join(', ') || '–'}${skip.length ? ` · ohne EZB-Kurs: ${skip.join(', ')}` : ''}`);
    } catch (e) { showToast('Kurse nicht abrufbar: ' + e.message); }
  }

  /* ---------------- Anreise (data/anreise.json, öffentlich) ---------------- */
  let anreiseEditId = null;
  async function commitJsonFile(path, fallback, mutate, message) {
    if (!session.bundle.token) throw new Error('Noch kein GitHub-Token hinterlegt. Unter 🔐 «Token ersetzen» eintragen.');
    let cur = fallback;
    try {
      const r = await gh(session.bundle.token, repoPath(`/contents/${path}?ref=${REPO.branch}`));
      cur = JSON.parse(dec.decode(b64ToBytes(r.content.replace(/\n/g, ''))));
    } catch (e) { if (!/GitHub 404/.test(e.message)) throw e; }
    const next = mutate(cur);
    await commitFiles(session.bundle.token, [{ path, base64: utf8B64(JSON.stringify(next, null, 1) + '\n') }], message);
    return next;
  }
  function editAnreise(id) {
    if (!requireSession()) return;
    const l = id ? ANREISE.find(x => x.id === id) : null;
    anreiseEditId = l ? l.id : null;
    const cur = l || { art: 'zug', richtung: ANREISE.length ? 'rueck' : 'hin', status: 'offen', stage: ANREISE.length ? STAGES[STAGES.length - 1].id : STAGES[0].id };
    if (!l) { const st = STAGES.find(x => x.id === cur.stage); cur.datum = st ? stageIso(st) : ''; }
    const opt = (obj, sel) => Object.entries(obj).map(([k, v]) => `<option value="${k}" ${k === sel ? 'selected' : ''}>${typeof v === 'string' ? v : (v.icon ? v.icon + ' ' : '') + (v.label || v.name)}</option>`).join('');
    const anb = art => `<option value="">— später wählen</option>` + anbieterFor(art).map(([k, a]) => `<option value="${k}" ${k === cur.anbieter ? 'selected' : ''}>${esc(a.name)}</option>`).join('');
    $('lokal-title').textContent = l ? '✎ Abschnitt bearbeiten' : '🚄 Neuer Abschnitt';
    $('lokal-body').innerHTML = `
      <div class="grid grid-cols-2 gap-2">
        <label class="text-xs" style="color:var(--text-muted);">Verkehrsmittel<select id="ar-art" class="admin-input mt-1" onchange="document.getElementById('ar-anbieter').innerHTML=AdminApp.anbieterOptions(this.value); document.getElementById('ar-codes').style.display=this.value==='flug'?'':'none'; document.getElementById('ar-bis-wrap').style.display=this.value==='mietauto'?'':'none';">${opt(ANREISE_ARTEN, cur.art)}</select></label>
        <label class="text-xs" style="color:var(--text-muted);">Richtung<select id="ar-richtung" class="admin-input mt-1">${opt(ANREISE_RICHTUNG, cur.richtung)}</select></label>
        <label class="text-xs" style="color:var(--text-muted);">Von<input id="ar-von" class="admin-input mt-1" value="${esc(cur.von || '')}" placeholder="Zürich HB" /></label>
        <label class="text-xs" style="color:var(--text-muted);">Nach<input id="ar-nach" class="admin-input mt-1" value="${esc(cur.nach || '')}" placeholder="Paris Gare de Lyon" /></label>
        <div id="ar-codes" class="col-span-2 grid grid-cols-2 gap-2" style="${cur.art === 'flug' ? '' : 'display:none;'}">
          <label class="text-xs" style="color:var(--text-muted);">Flughafen von (IATA)<input id="ar-voncode" maxlength="3" class="admin-input mt-1" value="${esc(cur.vonCode || '')}" placeholder="ZRH" /></label>
          <label class="text-xs" style="color:var(--text-muted);">Flughafen nach (IATA)<input id="ar-nachcode" maxlength="3" class="admin-input mt-1" value="${esc(cur.nachCode || '')}" placeholder="SCL" /></label>
        </div>
        <label class="text-xs" style="color:var(--text-muted);">Datum<input id="ar-datum" type="date" class="admin-input mt-1" value="${esc(cur.datum || '')}" /></label>
        <label id="ar-bis-wrap" class="text-xs" style="color:var(--text-muted); ${cur.art === 'mietauto' ? '' : 'display:none;'}">Rückgabe<input id="ar-bis" type="date" class="admin-input mt-1" value="${esc(cur.bis || '')}" /></label>
        <label class="text-xs" style="color:var(--text-muted);">Abfahrt<input id="ar-zeit" class="admin-input mt-1" value="${esc(cur.zeit || '')}" placeholder="07:34" /></label>
        <label class="text-xs" style="color:var(--text-muted);">Ankunft<input id="ar-ankunft" class="admin-input mt-1" value="${esc(cur.ankunft || '')}" placeholder="11:38" /></label>
        <label class="text-xs" style="color:var(--text-muted);">Nummer<input id="ar-nummer" class="admin-input mt-1" value="${esc(cur.nummer || '')}" placeholder="TGV 9218 / LX 92" /></label>
        <label class="text-xs" style="color:var(--text-muted);">Tag<select id="ar-stage" class="admin-input mt-1"><option value="">—</option>${STAGES.map(st => `<option value="${st.id}" ${st.id === cur.stage ? 'selected' : ''}>${esc(st.day)} · ${esc(st.date)}</option>`).join('')}</select></label>
        <label class="col-span-2 text-xs" style="color:var(--text-muted);">Buchungsseite<select id="ar-anbieter" class="admin-input mt-1">${anb(cur.art)}</select></label>
        <label class="col-span-2 text-xs" style="color:var(--text-muted);">Link zur Buchung (nur im Admin sichtbar)<input id="ar-link" class="admin-input mt-1" value="${esc(cur.link || '')}" placeholder="https://…" /></label>
        <label class="text-xs" style="color:var(--text-muted);">Status<select id="ar-status" class="admin-input mt-1">${opt(ANREISE_STATUS, cur.status || 'offen')}</select></label>
        <label class="col-span-2 text-xs" style="color:var(--text-muted);">Notiz (öffentlich)<textarea id="ar-notiz" rows="2" maxlength="300" class="admin-input mt-1" placeholder="z. B. Sitzplätze 1. Klasse, Wagen 11">${esc(cur.notiz || '')}</textarea></label>
      </div>
      <div class="flex justify-between gap-2 mt-4">
        ${l ? `<button onclick="AdminApp.deleteAnreise('${esc(l.id)}')" class="px-3.5 py-2 rounded-full text-xs font-semibold text-white" style="background:#ff453a;">🗑 Entfernen</button>` : '<span></span>'}
        <span class="flex gap-2">
          <button onclick="closeModal('modal-lokal')" class="px-3.5 py-2 rounded-full text-xs font-semibold" style="background:var(--pill-res-bg);">Abbrechen</button>
          <button id="ar-save" onclick="AdminApp.saveAnreise()" class="admin-btn">Speichern</button>
        </span>
      </div>
      <p class="text-[11px] mt-3" style="color:var(--text-muted);">Die Orte für die Karte sucht das Speichern selbst (OpenStreetMap; Flüge über den IATA-Code). Preise als Ausgabe erfassen (💰 Kosten): die bleiben verschlüsselt.</p>`;
    $('modal-lokal').classList.remove('hidden');
  }
  // Ort für die Anreise-Karte: Flughafen über IATA-Code, sonst über den Namen (Nominatim, ODbL).
  async function anreiseGeocode(name, code, art) {
    const q = art === 'flug' && code ? code + ' airport' : name;
    if (!q) return null;
    try {
      const r = await fetch('https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q=' + encodeURIComponent(q), { headers: { 'Accept-Language': 'de' } });
      const j = await r.json();
      return j[0] ? [Math.round(+j[0].lon * 1e4) / 1e4, Math.round(+j[0].lat * 1e4) / 1e4] : null;
    } catch (e) { return null; }
  }
  async function saveAnreise() {
    const v = id => $(id).value.trim();
    const link = v('ar-link');
    if (link && !/^https?:\/\//.test(link)) return showToast('Der Link muss mit https:// beginnen.');
    if (!v('ar-von')) return showToast('Bitte «Von» angeben.');
    const art = v('ar-art');
    const entry = {
      id: anreiseEditId || uid(), art, richtung: v('ar-richtung'), von: v('ar-von'), nach: v('ar-nach'),
      vonCode: art === 'flug' ? v('ar-voncode').toUpperCase() : '', nachCode: art === 'flug' ? v('ar-nachcode').toUpperCase() : '',
      datum: v('ar-datum'), bis: art === 'mietauto' ? v('ar-bis') : '', zeit: v('ar-zeit'), ankunft: v('ar-ankunft'),
      nummer: v('ar-nummer'), stage: v('ar-stage'), anbieter: v('ar-anbieter'), link, status: v('ar-status'), notiz: v('ar-notiz')
    };
    Object.keys(entry).forEach(k => { if (entry[k] === '') delete entry[k]; });
    const btn = $('ar-save'); btn.disabled = true; btn.textContent = 'Speichere …';
    // Koordinaten behalten, solange Ort und Code gleich bleiben; sonst neu suchen
    const old = ANREISE.find(x => x.id === entry.id) || {};
    for (const side of ['von', 'nach']) {
      if (!entry[side]) continue;
      const same = old[side] === entry[side] && (old[side + 'Code'] || '') === (entry[side + 'Code'] || '') && old.art === art;
      const c = same && old[side + 'Coords'] ? old[side + 'Coords'] : await anreiseGeocode(entry[side], entry[side + 'Code'], art);
      if (c) entry[side + 'Coords'] = c;
    }
    if (old.via && art === 'flug') entry.via = old.via;
    try {
      ANREISE = await commitJsonFile('data/anreise.json', [], list => [...(Array.isArray(list) ? list : []).filter(x => x.id !== entry.id), entry].sort(anreiseSort),
        `Anreise: ${entry.von}${entry.nach ? ' – ' + entry.nach : ''} (${entry.datum || 'ohne Datum'})`);
      afterAnreiseChange(true);
      closeModal('modal-lokal');
      showToast('Gespeichert. Öffentlich sichtbar in etwa 1–2 Minuten.');
    } catch (e) { showToast('Speichern fehlgeschlagen: ' + e.message); btn.disabled = false; btn.textContent = 'Speichern'; }
  }
  async function deleteAnreise(id) {
    const l = ANREISE.find(x => x.id === id);
    if (!l || !confirm(`Abschnitt «${l.von} – ${l.nach || ''}» entfernen?`)) return;
    try {
      ANREISE = await commitJsonFile('data/anreise.json', [], list => (Array.isArray(list) ? list : []).filter(x => x.id !== id), `Anreise: ${l.von} – ${l.nach || ''} entfernt`);
      afterAnreiseChange(true);
      closeModal('modal-lokal');
      showToast('Entfernt.');
    } catch (e) { showToast('Entfernen fehlgeschlagen: ' + e.message); }
  }

  /* ---------------- Hotels (data/hotels.json, öffentlich) ---------------- */
  let hotelEditId = null;
  let hotelUploads = [];   // neue Bilder: { name, file }
  let hotelOsmRef = null;
  function editHotel(stayId) {
    if (!requireSession()) return;
    const st = hotelStays().find(x => x.id === stayId);
    if (!st) return;
    hotelEditId = stayId;
    hotelUploads = []; hotelOsmRef = null;
    const i = st.info;
    const c = hotelCoords(st);
    const cand = photos.map(getEffPhoto).filter(p => p.date && p.date >= st.checkin && p.date <= st.checkout)
      .map(p => ({ p, d: p.coords && c ? distM(c, p.coords) : 1e9 })).sort((x, y) => x.d - y.d).slice(0, 24);
    const chosen = Array.isArray(i.bilder) ? i.bilder : [];
    const inp = (id, label, val, ph = '') => `<label class="block text-xs" style="color:var(--text-muted);">${label}<input id="${id}" class="admin-input mt-1" value="${esc(val || '')}" placeholder="${esc(ph)}" /></label>`;
    $('lokal-title').textContent = `🛏️ ${st.label} · ${st.ort}`;
    $('lokal-body').innerHTML = `
      <div class="space-y-2">
        <div class="flex gap-2">
          <div class="flex-1">${inp('ht-name', 'Hotel', i.name, 'Name des Hotels')}</div>
          <button type="button" onclick="AdminApp.hotelFromOsm()" class="self-end shrink-0 px-3 py-2 rounded-full text-xs font-semibold" style="background:var(--pill-res-bg);">🔎 OSM</button>
        </div>
        <span id="ht-osm-res" class="block text-[11px]"></span>
        <div class="grid grid-cols-2 gap-2">
          <label class="block text-xs" style="color:var(--text-muted);">Art<select id="ht-typ" class="admin-input mt-1">${['Hotel', 'Gästehaus', 'Bed & Breakfast', 'Lodge', 'Apartment', 'Ferienhaus', 'Unterkunft'].map(t => `<option ${t === (i.typ || 'Hotel') ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
          <label class="block text-xs" style="color:var(--text-muted);">Sterne<select id="ht-sterne" class="admin-input mt-1"><option value="">—</option>${[1, 2, 3, 4, 5].map(n => `<option value="${n}" ${n === i.sterne ? 'selected' : ''}>${'★'.repeat(n)}</option>`).join('')}</select></label>
        </div>
        ${inp('ht-adresse', 'Adresse', i.adresse, 'Strasse Nr., PLZ Ort')}
        <div class="grid grid-cols-2 gap-2">
          ${inp('ht-webseite', 'Webseite', i.webseite, 'https://…')}
          ${inp('ht-telefon', 'Telefon', i.telefon, '+33 …')}
        </div>
        ${inp('ht-link', 'Link zur Buchung (öffentlich als «Unser Hotel»)', i.link, 'https://www.booking.com/hotel/…')}
        ${inp('ht-ausstattung', 'Ausstattung (mit Komma)', (i.ausstattung || []).join(', '), 'Frühstück, Parkplatz, WLAN, Meerblick')}
        <label class="block text-xs" style="color:var(--text-muted);">Beschreibung (eigene Worte, öffentlich)<textarea id="ht-beschreibung" rows="3" maxlength="600" class="admin-input mt-1">${esc(i.beschreibung || '')}</textarea></label>
        <div class="grid grid-cols-2 gap-2">
          ${inp('ht-coords', 'Position (Breite, Länge)', i.coords ? i.coords[1] + ', ' + i.coords[0] : '')}
          <label class="block text-xs" style="color:var(--text-muted);">Status<select id="ht-status" class="admin-input mt-1">${Object.entries(HOTEL_STATUS).map(([k, v]) => `<option value="${k}" ${k === (i.status || 'offen') ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
        </div>
        <label class="block text-xs" style="color:var(--text-muted);">Notiz (öffentlich)<textarea id="ht-notiz" rows="2" maxlength="300" class="admin-input mt-1">${esc(i.notiz || '')}</textarea></label>
        <div class="text-xs font-semibold pt-2">Bilder</div>
        <p class="text-[11px]" style="color:var(--text-muted);">Ohne Auswahl zeigt die Seite automatisch eure Fotos bis 150 m vom Hotel. Bilder von Booking oder der Hotel-Webseite nicht kopieren (Urheberrecht); dafür gibt es die Links.</p>
        <div id="ht-pics" class="grid grid-cols-4 gap-1">
          ${cand.map(({ p, d }) => `<label class="relative block cursor-pointer"><input type="checkbox" value="${esc(p.file)}" ${chosen.includes(p.file) ? 'checked' : ''} class="absolute top-1 left-1 z-10" /><img src="${esc(getThumbSrc(p.file))}" class="w-full h-16 object-cover rounded" loading="lazy" /><span class="absolute bottom-0 right-0 text-[9px] px-1 bg-black/70 text-white rounded-tl">${d < 1e8 ? (d < 1000 ? Math.round(d) + ' m' : (d / 1000).toFixed(1) + ' km') : '–'}</span></label>`).join('') || '<span class="col-span-4 text-[11px]" style="color:var(--text-muted);">Keine Galerie-Fotos an diesen Tagen.</span>'}
          ${chosen.filter(f => !cand.some(x => x.p.file === f)).map(f => `<label class="relative block"><input type="checkbox" value="${esc(f)}" checked class="absolute top-1 left-1 z-10" /><img src="${esc(getPhotoSrc(f))}" class="w-full h-16 object-cover rounded" /></label>`).join('')}
        </div>
        <label class="inline-block mt-1 px-3 py-1.5 rounded-full text-xs font-semibold cursor-pointer" style="background:var(--pill-res-bg);">+ Eigene Bilder hochladen<input type="file" accept="image/*" multiple class="hidden" onchange="AdminApp.hotelUpload(this.files); this.value='';" /></label>
        <span id="ht-up" class="text-[11px] ml-2" style="color:var(--text-muted);"></span>
      </div>
      <div class="flex justify-end gap-2 mt-4">
        <button onclick="closeModal('modal-lokal')" class="px-3.5 py-2 rounded-full text-xs font-semibold" style="background:var(--pill-res-bg);">Abbrechen</button>
        <button id="ht-save" onclick="AdminApp.saveHotel()" class="admin-btn">Speichern</button>
      </div>
      <p class="text-[11px] mt-3" style="color:var(--text-muted);">Preise nicht hier, sondern als Ausgabe (💰 Kosten): die bleiben verschlüsselt.</p>`;
    $('modal-lokal').classList.remove('hidden');
  }
  async function hotelFromOsm() {
    const st = hotelStays().find(x => x.id === hotelEditId);
    const name = $('ht-name').value.trim();
    const res = $('ht-osm-res');
    if (!name) { res.textContent = 'Bitte zuerst den Namen eingeben.'; return; }
    res.textContent = 'Suche in OpenStreetMap …';
    try {
      const c = st.coords;
      const q = new URLSearchParams({ q: `${name}, ${st.ort}`, format: 'jsonv2', extratags: 1, addressdetails: 1, limit: 5, 'accept-language': 'de', viewbox: `${c[0] - 1},${c[1] + 1},${c[0] + 1},${c[1] - 1}` });
      let r = await (await fetch('https://nominatim.openstreetmap.org/search?' + q)).json();
      if (!r.length) { q.set('q', name); r = await (await fetch('https://nominatim.openstreetmap.org/search?' + q)).json(); }
      const h = r.find(x => ['tourism', 'amenity', 'building'].includes(x.category)) || r[0];
      if (!h) { res.textContent = 'Nicht gefunden. Angaben von Hand eintragen.'; return; }
      const a = h.address || {}, e = h.extratags || {};
      const street = [a.road, a.house_number].filter(Boolean).join(' ');
      const city = a.city || a.town || a.village || a.hamlet || a.municipality || '';
      const set = (id, v) => { if (v && !$(id).value) $(id).value = v; };
      set('ht-adresse', [street, [a.postcode, city].filter(Boolean).join(' ')].filter(Boolean).join(', '));
      let web = e.website || e['contact:website'] || '';
      if (web && !/^https?:\/\//.test(web)) web = 'https://' + web;
      set('ht-webseite', web);
      set('ht-telefon', e.phone || e['contact:phone'] || '');
      if (/^\d$/.test(e.stars || '') && !$('ht-sterne').value) $('ht-sterne').value = e.stars;
      $('ht-coords').value = `${Number(h.lat).toFixed(5)}, ${Number(h.lon).toFixed(5)}`;
      const aus = [];
      if (['wlan', 'yes'].includes(e.internet_access)) aus.push('WLAN');
      if (e.breakfast === 'yes') aus.push('Frühstück');
      if (e.parking || e['parking:fee']) aus.push('Parkplatz');
      set('ht-ausstattung', aus.join(', '));
      hotelOsmRef = `${h.osm_type}/${h.osm_id}`;
      res.textContent = 'Gefunden: ' + h.display_name;
    } catch (e) { res.textContent = 'Suche fehlgeschlagen: ' + e.message; }
  }
  function hotelUpload(files) {
    [...files].forEach(f => hotelUploads.push({ name: `hotels/${hotelEditId}-${uid()}.jpg`, file: f }));
    $('ht-up').textContent = `${hotelUploads.length} ${hotelUploads.length === 1 ? 'Bild' : 'Bilder'} bereit (werden beim Speichern hochgeladen, ohne GPS-Daten).`;
  }
  async function saveHotel() {
    const st = hotelStays().find(x => x.id === hotelEditId);
    const coords = parseCoords($('ht-coords').value);
    if (coords === undefined) return showToast('Position nicht erkannt.');
    const link = $('ht-link').value.trim(), web = $('ht-webseite').value.trim();
    if (link && !/^https?:\/\//.test(link)) return showToast('Der Buchungslink muss mit https:// beginnen.');
    if (web && !/^https?:\/\//.test(web)) return showToast('Die Webseite muss mit https:// beginnen.');
    const bilder = [...document.querySelectorAll('#ht-pics input:checked')].map(x => x.value).concat(hotelUploads.map(u => u.name));
    const old = HOTELS.aufenthalte[hotelEditId] || {};
    const info = {
      name: $('ht-name').value.trim(), typ: $('ht-typ').value, sterne: Number($('ht-sterne').value) || null,
      adresse: $('ht-adresse').value.trim(), webseite: web, telefon: $('ht-telefon').value.trim(), link,
      ausstattung: $('ht-ausstattung').value.split(',').map(x => x.trim()).filter(Boolean),
      beschreibung: $('ht-beschreibung').value.trim(), status: $('ht-status').value, notiz: $('ht-notiz').value.trim(),
      coords, bilder, osm: hotelOsmRef || old.osm, quelle: (hotelOsmRef || old.quelle === 'osm') ? 'osm' : null
    };
    Object.keys(info).forEach(k => { const v = info[k]; if (v === '' || v == null || (Array.isArray(v) && !v.length) || v === 'offen') delete info[k]; });
    const btn = $('ht-save'); btn.disabled = true; btn.textContent = 'Speichere …';
    try {
      const extra = [];
      for (const u of hotelUploads) {
        extra.push({ path: `img/${u.name}`, base64: await resizeToJpegB64(u.file, MAX_EDGE, JPEG_Q) });
        extra.push({ path: `img/thumb/${u.name}`, base64: await resizeToJpegB64(u.file, THUMB_EDGE, 0.74) });
      }
      await commitHotels(h => { h.aufenthalte = h.aufenthalte || {}; if (Object.keys(info).length) h.aufenthalte[hotelEditId] = info; else delete h.aufenthalte[hotelEditId]; return h; },
        `Hotels: ${info.name || st.ort} (${hotelEditId})${extra.length ? `, ${extra.length / 2} Bilder` : ''}`, extra);
      hotelUploads = []; hotelOsmRef = null;
      closeModal('modal-lokal');
      showToast('Gespeichert. Öffentlich sichtbar in etwa 1–2 Minuten.');
    } catch (e) { showToast('Speichern fehlgeschlagen: ' + e.message); btn.disabled = false; btn.textContent = 'Speichern'; }
  }
  async function saveHotelCriteria() {
    if (!requireSession() || !hotelDraft) return;
    try {
      const k = { ...hotelDraft };
      await commitHotels(h => ({ ...h, kriterien: k }), 'Hotels: Rahmenbedingungen');
      hotelDraft = null;
      afterHotelsChange(true);
      showToast('Rahmenbedingungen gespeichert.');
    } catch (e) { showToast('Speichern fehlgeschlagen: ' + e.message); }
  }
  async function commitHotels(mutate, message, extraFiles = []) {
    if (!session.bundle.token) throw new Error('Noch kein GitHub-Token hinterlegt. Unter 🔐 «Token ersetzen» eintragen.');
    let cur = { kriterien: {}, aufenthalte: {} };
    try {
      const r = await gh(session.bundle.token, repoPath(`/contents/data/hotels.json?ref=${REPO.branch}`));
      cur = JSON.parse(dec.decode(b64ToBytes(r.content.replace(/\n/g, ''))));
    } catch (e) { if (!/GitHub 404/.test(e.message)) throw e; }
    const next = mutate(cur);
    await commitFiles(session.bundle.token, [...extraFiles, { path: 'data/hotels.json', base64: utf8B64(JSON.stringify(next, null, 1) + '\n') }], message);
    HOTELS = { kriterien: { ...HOTEL_DEFAULT, ...(TRIP.hotelDefaults || {}), ...(next.kriterien || {}) }, aufenthalte: next.aufenthalte || {} };
    afterHotelsChange(true);
    refreshCostPins();
  }

  /* ---------------- Einstellungen ---------------- */
  function openSettings() {
    if (!requireSession()) return;
    $('modal-admin-settings').classList.remove('hidden');
  }
  async function changePassword() {
    const p1 = $('set-pw1').value, p2 = $('set-pw2').value;
    if (p1.length < MIN_PW) return showToast(`Mindestens ${MIN_PW} Zeichen.`);
    if (p1 !== p2) return showToast('Die Passwörter stimmen nicht überein.');
    const old = session.password;
    session.password = p1;
    try {
      await saveBundle('Admin: Passwort geändert (Bündel neu verschlüsselt)');
      $('set-pw1').value = $('set-pw2').value = '';
      showToast('Passwort geändert.');
    } catch (e) {
      session.password = old;
      showToast('Fehlgeschlagen: ' + e.message);
    }
  }
  async function replaceToken() {
    const token = $('set-token').value.trim();
    if (!token) return showToast('Bitte den neuen Token einfügen.');
    try {
      await gh(token, repoPath(''));
      const old = session.bundle.token;
      session.bundle.token = token;
      try { await saveBundle('Admin: GitHub-Token ersetzt'); }
      catch (e) { session.bundle.token = old; throw e; }
      $('set-token').value = '';
      showToast('Token ersetzt.');
    } catch (e) {
      showToast('Fehlgeschlagen: ' + e.message);
    }
  }
  function logout() {
    if (costsDirty && !confirm('Ungespeicherte Kosten gehen verloren. Abmelden?')) return;
    session = null;
    location.href = './';
  }

  /* ---------------- Start ---------------- */
  /* ---------------- Reiseplanung mit KI (Admin, privat im verschlüsselten Bündel) ----------------
     Wunsch (Art, Verkehrsmittel, Ziele, Aktivitäten, Attraktionen) -> Vorschlag von Claude (strukturierte Ausgabe)
     -> Tage mit Tagesziel und Zwischenzielen bearbeiten (Suche oder Wahl auf der Karte) -> Routen über OSRM (OpenStreetMap). */
  const PLAN_ART = { rundreise: 'Rundreise', oneway: 'One-Way', stern: 'Sternfahrt' };
  const PLAN_MITTEL = {
    motorrad: ['🏍️', 'Motorrad', 'car'], auto: ['🚗', 'Auto', 'car'], wohnmobil: ['🚐', 'Wohnmobil', 'car'],
    velo: ['🚲', 'Velo', 'bike'], ebike: ['⚡', 'E-Bike', 'bike'], fuss: ['🥾', 'Zu Fuss', 'foot'], oev: ['🚆', 'Zug & ÖV', null]
  };
  const PLAN_AKT = ['Wandern', 'Natur & Parks', 'Pässe & Kurven', 'Strände & Küste', 'Kultur & Geschichte', 'Städte', 'Kulinarik', 'Wein & Bier',
    'Fotografie', 'Märkte', 'Wellness', 'Abenteuer & Sport', 'Mit Kindern'];
  const PLAN_UNTERKUNFT = { hotel: 'Hotel', bnb: 'B&B / Gästehaus', camping: 'Camping', huette: 'Hütte', egal: 'egal' };
  const PLAN_TEMPO = { gemuetlich: 'gemütlich', normal: 'normal', sportlich: 'sportlich' };
  const PLAN_STOP = { attraktion: '🏛️', aussicht: '📸', natur: '🌿', pause: '☕', aktivitaet: '🥾', essen: '🍽️', ort: '•' };
  const PLAN_STOP_ALL = { ...PLAN_STOP, via: '◦' };   // via: Wegpunkt, nur für die Linienführung
  const PLAN_COLORS = ['#FF375F', '#FF9F0A', '#FFD60A', '#30D158', '#64D2FF', '#0A84FF', '#5E5CE6', '#BF5AF2'];
  const PLAN_MODEL = 'claude-opus-5-5';
  const PLAN_SDK = 'https://esm.sh/@anthropic-ai/sdk@1.25.0';
  let planUi = { tab: 'wunsch', open: null, busy: false, chars: 0, keyOpen: false, routing: false, pois: [], sights: false, sightList: [], pt: null };

  function planState() {
    const b = session.bundle;
    b.planung = b.planung || {};
    b.planung.wunsch = {
      art: 'rundreise', mittel: 'auto', start: '', ziel: '', von: '', tage: 7, tagesKm: 250, tempo: 'normal',
      regionen: '', aktivitaeten: [], attraktionen: '', unterkunft: 'hotel', personen: members().length, hinweise: '',
      ...(b.planung.wunsch || {})
    };
    return b.planung;
  }
  const ORT_SCHEMA = { type: 'object', additionalProperties: false, required: ['name', 'lat', 'lon'],
    properties: { name: { type: 'string' }, lat: { type: 'number' }, lon: { type: 'number' } } };
  const PLAN_SCHEMA = {
    type: 'object', additionalProperties: false, required: ['titel', 'zusammenfassung', 'start', 'tage'],
    properties: {
      titel: { type: 'string' }, zusammenfassung: { type: 'string' }, start: ORT_SCHEMA,
      tage: { type: 'array', items: {
        type: 'object', additionalProperties: false,
        required: ['titel', 'ziel', 'zwischenziele', 'km', 'fahrzeit', 'highlights', 'aktivitaeten', 'uebernachtung', 'notiz'],
        properties: {
          titel: { type: 'string' }, ziel: ORT_SCHEMA,
          zwischenziele: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['name', 'lat', 'lon', 'art'],
            properties: { name: { type: 'string' }, lat: { type: 'number' }, lon: { type: 'number' },
              art: { type: 'string', enum: Object.keys(PLAN_STOP) } } } },
          km: { type: 'number' }, fahrzeit: { type: 'string' },
          highlights: { type: 'array', items: { type: 'string' } }, aktivitaeten: { type: 'array', items: { type: 'string' } },
          uebernachtung: { type: 'string' }, notiz: { type: 'string' }
        }
      } }
    }
  };
  const PLAN_SYSTEM = `Du planst Reisen für eine kleine Gruppe und antwortest auf Deutsch (Schweizer Rechtschreibung, «ss» statt «ß»).
Erstelle einen Tagesplan, der zum Wunsch passt: realistische Tagesdistanzen für das Verkehrsmittel und das Tempo, Zeit für die gewünschten Aktivitäten und Attraktionen, sinnvolle Reihenfolge ohne unnötige Umwege.
Jeder Tag endet am Übernachtungsort («ziel»); der Tag beginnt am Ziel des Vortags, Tag 1 am Start. Bei einer Rundreise endet der letzte Tag am Start. Bei einer Sternfahrt bleibt das Ziel jeden Tag der Standort, die Ausflüge sind Zwischenziele. Ein Ruhetag hat das gleiche Ziel wie der Vortag und 0 km.
Zwischenziele sind konkrete Orte unterwegs (Attraktion, Aussichtspunkt, Pause, Aktivität, Essen), höchstens fünf pro Tag, in Fahrreihenfolge.
Koordinaten in Dezimalgrad (WGS84), so genau wie möglich auf den Ort oder die Attraktion. «km» ist die geschätzte Tagesdistanz, «fahrzeit» z. B. «3 h 30».
«highlights» und «aktivitaeten» kurz und konkret; «uebernachtung» nennt eine passende Art und Lage, kein erfundenes Hotel. «notiz» für praktische Hinweise (Fähre, Pass offen, Reservation nötig), sonst leer.`;

  function planPrompt(w) {
    const m = PLAN_MITTEL[w.mittel] || PLAN_MITTEL.auto;
    return [
      `Reiseart: ${PLAN_ART[w.art] || w.art}`,
      `Verkehrsmittel: ${m[1]}`,
      `Start: ${w.start}`,
      w.art === 'oneway' && w.ziel ? `Ziel: ${w.ziel}` : '',
      w.von ? `Beginn: ${w.von}` : '',
      `Anzahl Tage: ${w.tage}`,
      w.tagesKm ? `Höchstens etwa ${w.tagesKm} km pro Tag` : '',
      `Tempo: ${PLAN_TEMPO[w.tempo] || w.tempo}`,
      `Personen: ${w.personen}`,
      w.regionen ? `Gewünschte Ziele und Regionen: ${w.regionen}` : '',
      (w.aktivitaeten || []).length ? `Gewünschte Aktivitäten: ${w.aktivitaeten.join(', ')}` : '',
      w.attraktionen ? `Zu besichtigende Attraktionen: ${w.attraktionen}` : '',
      `Unterkunft: ${PLAN_UNTERKUNFT[w.unterkunft] || w.unterkunft}`,
      w.hinweise ? `Weitere Wünsche: ${w.hinweise}` : ''
    ].filter(Boolean).join('\n');
  }
  const okCoord = o => o && Number.isFinite(+o.lat) && Number.isFinite(+o.lon) && Math.abs(+o.lat) <= 90 && Math.abs(+o.lon) <= 180;
  const toOrt = o => (okCoord(o) ? { name: String(o.name || '').trim() || 'Ort', coords: [Math.round(+o.lon * 1e5) / 1e5, Math.round(+o.lat * 1e5) / 1e5] } : null);
  function normalizePlan(out) {
    return {
      titel: String(out.titel || ''), zusammenfassung: String(out.zusammenfassung || ''), start: toOrt(out.start),
      tage: (out.tage || []).map(d => ({
        id: uid(), titel: String(d.titel || ''), ziel: toOrt(d.ziel),
        zwischen: (d.zwischenziele || []).map(z => ({ id: uid(), art: PLAN_STOP[z.art] ? z.art : 'ort', ...toOrt(z) })).filter(z => z.coords),
        kiKm: Math.round(Number(d.km) || 0), fahrzeit: String(d.fahrzeit || ''),
        highlights: (d.highlights || []).map(String), aktivitaeten: (d.aktivitaeten || []).map(String),
        uebernachtung: String(d.uebernachtung || ''), notiz: String(d.notiz || '')
      }))
    };
  }

  async function planAi() {
    const p = planState(), w = p.wunsch;
    if (!session.bundle.anthropicKey) { planUi.keyOpen = true; renderPlanner(); return showToast('Bitte zuerst den Claude-API-Schlüssel eintragen.'); }
    if (!String(w.start).trim()) return showToast('Bitte den Startort angeben.');
    if (p.vorschlag && !confirm('Einen neuen Vorschlag erstellen? Der bisherige Plan mit deinen Änderungen wird ersetzt.')) return;
    planUi.busy = true; planUi.chars = 0; renderPlanner();
    let Anthropic = null;
    try {
      ({ default: Anthropic } = await import(PLAN_SDK));
      // Eigener Schlüssel, nur in diesem Browser verwendet (liegt verschlüsselt im Bündel)
      const client = new Anthropic({ apiKey: session.bundle.anthropicKey, dangerouslyAllowBrowser: true });
      const stream = client.beta.messages.stream({
        model: PLAN_MODEL,
        max_tokens: 64000,
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        output_config: { effort: 'high', format: { type: 'json_schema', schema: PLAN_SCHEMA } },
        system: PLAN_SYSTEM,
        messages: [{ role: 'user', content: planPrompt(w) }]
      });
      stream.on('text', t => { planUi.chars += t.length; const el = $('plan-progress'); if (el) el.textContent = `Schreibt den Plan … ${Math.round(planUi.chars / 100) / 10}k Zeichen`; });
      const msg = await stream.finalMessage();
      if (msg.stop_reason === 'refusal') throw new Error('Claude hat die Anfrage abgelehnt. Wunsch anders formulieren.');
      if (msg.stop_reason === 'max_tokens') throw new Error('Die Antwort war zu lang. Weniger Tage oder weniger Details wählen.');
      const text = msg.content.filter(b => b.type === 'text').map(b => b.text).join('');
      const plan = normalizePlan(JSON.parse(text));
      if (!plan.tage.length) throw new Error('Der Vorschlag enthält keine Tage.');
      p.vorschlag = plan; p.stand = new Date().toISOString(); p.modell = msg.model;
      planUi.busy = false; planUi.tab = 'plan'; planUi.open = 0;
      markChanged(); renderPlanner(); drawPlanMap(true);
      planRouteAll();
    } catch (e) {
      planUi.busy = false; renderPlanner();
      let m = e && e.message || String(e);
      if (Anthropic && e instanceof Anthropic.AuthenticationError) m = 'Der API-Schlüssel ist ungültig.';
      else if (Anthropic && e instanceof Anthropic.PermissionDeniedError) m = 'Der Schlüssel hat keinen Zugriff auf dieses Modell.';
      else if (Anthropic && e instanceof Anthropic.RateLimitError) m = 'Zu viele Anfragen. Bitte in einer Minute nochmals.';
      else if (Anthropic && e instanceof Anthropic.APIConnectionError) m = 'Keine Verbindung zur Claude-API.';
      else if (Anthropic && e instanceof Anthropic.APIError) m = `Claude-API: ${e.status || ''} ${m}`;
      showToast('Vorschlag fehlgeschlagen: ' + m);
    }
  }

  /* Routen: OSRM auf routing.openstreetmap.de (Auto-, Velo- und Fussprofil; Motorrad und Wohnmobil fahren mit dem Autoprofil).
     Zug & ÖV: gerade Linien. Die Geometrie wird ausgedünnt, damit das Bündel klein bleibt. */
  function dayPoints(v, i) {
    const d = v.tage[i], prev = i ? v.tage[i - 1].ziel : v.start;
    return [prev, ...(d.zwischen || []), d.ziel].filter(x => x && Array.isArray(x.coords));
  }
  function thin(coords, max = 300) {
    const step = Math.max(1, Math.ceil(coords.length / max));
    const out = coords.filter((c, i) => i % step === 0 || i === coords.length - 1);
    return out.map(c => [Math.round(c[0] * 1e5) / 1e5, Math.round(c[1] * 1e5) / 1e5]);
  }
  async function planRouteDay(i) {
    const p = planState(), v = p.vorschlag, d = v && v.tage[i];
    if (!d) return;
    const pts = dayPoints(v, i);
    const prof = (PLAN_MITTEL[p.wunsch.mittel] || PLAN_MITTEL.auto)[2];
    const same = pts.length === 2 && distM(pts[0].coords, pts[1].coords) < 50;
    delete d.alts;
    if (pts.length < 2 || same) { d.route = null; d.routeKm = 0; d.routeMin = 0; return; }
    if (!prof) {
      d.route = null; d.routeMin = null;
      d.routeKm = Math.round(pts.slice(1).reduce((a, x, k) => a + distM(pts[k].coords, x.coords), 0) / 1000);
      return;
    }
    // Varianten gibt OSRM nur ohne Zwischenpunkte
    const url = `https://routing.openstreetmap.de/routed-${prof}/route/v1/driving/${pts.map(x => x.coords.join(',')).join(';')}?overview=full&geometries=geojson${pts.length === 2 ? '&alternatives=2' : ''}`;
    const r = await fetch(url);
    const j = await r.json();
    if (j.code !== 'Ok' || !j.routes || !j.routes[0]) throw new Error(j.message || j.code || 'keine Route');
    const alts = j.routes.map(x => ({ coords: thin(x.geometry.coordinates), km: Math.round(x.distance / 1000), min: Math.round(x.duration / 60) }));
    if (alts.length > 1) d.alts = alts; else delete d.alts;
    d.altIdx = 0;
    d.route = alts[0].coords; d.routeKm = alts[0].km; d.routeMin = alts[0].min;
    d.importiert = false;
  }
  async function planRouteAll(only) {
    const p = planState(), v = p.vorschlag;
    if (!v || planUi.routing) return;
    planUi.routing = true; renderPlanner();
    const idx = only || v.tage.map((_, i) => i).filter(i => !v.tage[i].importiert);
    let fail = 0;
    for (const i of idx) {
      try { await planRouteDay(i); } catch (e) { fail++; }
      drawPlanMap(false);
      await new Promise(r => setTimeout(r, 400)); // öffentlicher Dienst: nicht drängeln
    }
    planUi.routing = false;
    markChanged(); renderPlanner(); drawPlanMap(false);
    if (fail) showToast(`${fail} ${fail === 1 ? 'Tag' : 'Tage'} ohne Route (Dienst nicht erreichbar oder kein Weg). Gerade Linie gezeigt.`);
  }
  // Nach einer Änderung an Tag i: Tag i und der Folgetag (sein Start ist das Ziel von Tag i)
  let planRouteTimer = null;
  function planChanged(i) {
    markChanged(); renderPlanner(); drawPlanMap(false);
    const v = planState().vorschlag;
    if (!v || i == null) return;
    clearTimeout(planRouteTimer);
    planRouteTimer = setTimeout(() => planRouteAll([i, i + 1].filter(k => k < v.tage.length)), 600);
  }

  function drawPlanMap(fit) {
    const p = planState(), v = p.vorschlag;
    if (!v) { MapEngine.drawPlan(null, []); return; }
    const features = [], items = [], seen = {};
    v.tage.forEach((d, i) => {
      const c = PLAN_COLORS[i % PLAN_COLORS.length];
      const pts = dayPoints(v, i);
      const coords = d.route && d.route.length > 1 ? d.route : pts.map(x => x.coords);
      if (planUi.open === i && d.alts && d.alts.length > 1) d.alts.forEach((a, k) => { if (k !== (d.altIdx || 0)) features.push({ type: 'Feature', properties: { c: '#8e8e93', alt: true, idx: k, day: i }, geometry: { type: 'LineString', coordinates: a.coords } }); });
      if (coords.length > 1) features.push({ type: 'Feature', properties: { c, routed: !!(d.route && d.route.length > 1), hl: planUi.open === i, day: i }, geometry: { type: 'LineString', coordinates: coords } });
      (d.zwischen || []).forEach(z => items.push({ id: 'pz-' + z.id, coords: z.coords, icon: PLAN_STOP_ALL[z.art] || '•', cls: z.art === 'via' ? 'pin-plan-via' : 'pin-plan-stop',
        badge: `Tag ${i + 1} · ${z.art === 'via' ? 'Wegpunkt (ziehen)' : 'Zwischenziel (ziehen)'}`, title: z.name, sub: d.titel, onclick: () => planFocus(i),
        draggable: true, ondragend: c2 => planMoved({ day: i, stop: z.id }, c2) }));
      if (d.ziel) {
        const key = d.ziel.coords.map(x => x.toFixed(3)).join(',');
        if (seen[key]) { seen[key].icon += ',' + (i + 1); seen[key].sub += ` · Tag ${i + 1}`; return; }
        seen[key] = { id: 'pd-' + d.id, coords: d.ziel.coords, icon: String(i + 1), cls: 'pin-plan', bg: c,
          badge: `Tag ${i + 1} · Tagesziel (ziehen)`, title: d.ziel.name, sub: d.titel, onclick: () => planFocus(i),
          draggable: true, ondragend: c2 => planMoved({ day: i, ziel: key }, c2) };
        items.push(seen[key]);
      }
    });
    if (v.start && !seen[v.start.coords.map(x => x.toFixed(3)).join(',')]) items.push({ id: 'pd-start', coords: v.start.coords, icon: '🏁', cls: 'pin-plan', bg: '#1c1c1e', badge: 'Start (ziehen)', title: v.start.name, sub: v.titel, onclick: () => planFocus(0),
      draggable: true, ondragend: c2 => planMoved({ start: true }, c2) });
    MapEngine.drawPlan({ type: 'FeatureCollection', features }, items);
    drawPoiLayer();
    if (fit) {
      const all = features.flatMap(f => f.geometry.coordinates).concat(items.map(x => x.coords));
      if (all.length) MapEngine.fitPts(all, 10);
    }
  }
  function planFocus(i) {
    planUi.tab = 'plan'; planUi.open = i;
    if (!document.getElementById('photo-drawer').classList.contains('open') || drawerCtx.type !== 'plan') openPlanner();
    else renderPlanner();
    drawPlanMap(false);
    const v = planState().vorschlag, d = v && v.tage[i];
    if (d) MapEngine.fitPts((d.route && d.route.length ? d.route : dayPoints(v, i).map(x => x.coords)), 12);
    setTimeout(() => { const el = $('plan-day-' + i); if (el) el.scrollIntoView({ block: 'start', behavior: 'smooth' }); }, 80);
  }

  // Ort suchen (Nominatim) oder auf der Karte wählen (Name per Rückwärtssuche)
  async function geocode(q) {
    const r = await fetch('https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q=' + encodeURIComponent(q), { headers: { 'Accept-Language': 'de' } });
    const j = await r.json();
    return j[0] ? { name: String(j[0].name || j[0].display_name.split(',')[0]), coords: [Math.round(+j[0].lon * 1e5) / 1e5, Math.round(+j[0].lat * 1e5) / 1e5] } : null;
  }
  async function reverseName(c) {
    try {
      const r = await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=14&lat=${c[1]}&lon=${c[0]}`, { headers: { 'Accept-Language': 'de' } });
      const j = await r.json();
      const a = j.address || {};
      return a.city || a.town || a.village || a.hamlet || a.municipality || j.name || (j.display_name || '').split(',')[0] || 'Punkt';
    } catch (e) { return 'Punkt'; }
  }
  // Ziel: { day, what: 'ziel' | 'stop' | 'start' }
  function planApplyOrt(target, ort) {
    const v = planState().vorschlag;
    if (!v || !ort) return;
    if (target.what === 'start') v.start = ort;
    else if (target.what === 'ziel') v.tage[target.day].ziel = ort;
    else {
      // dort einfügen, wo der Umweg am kleinsten ist
      const v0 = v.tage[target.day], z = v0.zwischen;
      const a0 = target.day ? v.tage[target.day - 1].ziel : v.start;
      const seq = [a0, ...z, v0.ziel].map(x => (x && x.coords) || null);
      let best = z.length, cost = Infinity;
      for (let k = 0; k <= z.length; k++) {
        const a = seq[k], b = seq[k + 1];
        const c = a && b ? distM(a, ort.coords) + distM(ort.coords, b) - distM(a, b) : a ? distM(a, ort.coords) : b ? distM(ort.coords, b) : 0;
        if (c < cost) { cost = c; best = k; }
      }
      z.splice(best, 0, { id: uid(), art: target.art || 'ort', ...ort });
    }
    planUi.open = target.day || 0;
    planChanged(target.what === 'start' ? 0 : target.day);
  }
  async function planSearch(day, what) {
    const inp = $(`plan-q-${what}-${day}`);
    const q = inp && inp.value.trim();
    if (!q) return showToast('Bitte einen Ort eingeben.');
    const ort = await geocode(q).catch(() => null);
    if (!ort) return showToast(`«${q}» nicht gefunden.`);
    planApplyOrt({ day, what }, ort);
  }
  function planPick(day, what) {
    showToast(what === 'stop' ? 'Auf der Karte tippen: Zwischenziel' : what === 'start' ? 'Auf der Karte tippen: Start' : `Auf der Karte tippen: Ziel Tag ${day + 1}`);
    MapEngine.pickOnce(async c => planApplyOrt({ day, what }, { name: await reverseName(c), coords: c }));
  }

  /* ---- Bearbeiten auf der Karte ---- */
  // Pin gezogen: Koordinate übernehmen, Name neu bestimmen (Wegpunkte bleiben «Wegpunkt»), betroffene Tage neu routen
  async function planMoved(what, c) {
    const v = planState().vorschlag;
    if (!v) return;
    if (what.start) { v.start = { name: await reverseName(c), coords: c }; planUi.open = 0; return planChanged(0); }
    if (what.ziel) {
      const name = await reverseName(c);
      // gleiche Tagesziele (Sternfahrt, Ruhetag) wandern gemeinsam
      let first = null;
      v.tage.forEach((d, i) => { if (d.ziel && d.ziel.coords.map(x => x.toFixed(3)).join(',') === what.ziel) { d.ziel = { name, coords: c }; if (first == null) first = i; } });
      planUi.open = first ?? what.day;
      planChanged(first ?? what.day);
      if (first != null) v.tage.forEach((d, i) => { if (i > first && d.ziel && d.ziel.coords === c) planRouteTimerExtra(i); });
      return;
    }
    const d = v.tage[what.day], z = d && d.zwischen.find(x => x.id === what.stop);
    if (!z) return;
    z.coords = c;
    if (z.art !== 'via') z.name = await reverseName(c);
    planUi.open = what.day;
    planChanged(what.day);
  }
  function planRouteTimerExtra(i) { setTimeout(() => planRouteAll([i, i + 1].filter(k => k < planState().vorschlag.tage.length)), 2500); }
  function nearestDay(c) {
    const v = planState().vorschlag;
    let best = 0, dist = Infinity;
    v.tage.forEach((d, i) => {
      const pts = d.route && d.route.length ? d.route : dayPoints(v, i).map(x => x.coords);
      pts.forEach(p => { const m = distM(p, c); if (m < dist) { dist = m; best = i; } });
    });
    return best;
  }
  // Klick auf der Karte (nur Filter «Planung»): auf der Route Wegpunkt setzen, auf einer Variante diese wählen, sonst Menü
  function planMapClick(c, hit) {
    const v = planState().vorschlag;
    if (!v) return;
    if (hit && hit.alt) return planAlt(+hit.day, +hit.idx);
    if (hit && hit.day != null && !hit.alt) {
      const day = +hit.day;
      planApplyOrt({ day, what: 'stop', art: 'via' }, { name: 'Wegpunkt', coords: c });
      return showToast('Wegpunkt eingefügt. Ziehen, um die Strecke anzupassen; in der Liste entfernen.');
    }
    planMenu({ name: '', coords: c, typ: '' }, true);
  }
  // Menü an einem Punkt: als Zwischenziel, neues Tagesziel oder Tagesziel ersetzen
  function planMenu(pt, lookup) {
    const v = planState().vorschlag;
    planUi.pt = { ...pt };
    const day = planUi.open != null ? planUi.open : nearestDay(pt.coords);
    const btn = 'display:block; width:100%; text-align:left; padding:6px 10px; margin-top:5px; border-radius:9px; font-size:12px; font-weight:600; background:var(--pill-res-bg, #2c2c2e);';
    const html = `<div style="font-size:12px;">
      <div id="plan-pop-name" style="font-weight:700; font-size:13px;">${esc(pt.name || 'Ort wird gesucht …')}</div>
      ${pt.typ ? `<div style="color:var(--text-muted,#999); font-size:11px;">${esc(pt.typ)}</div>` : ''}
      ${pt.link ? `<a href="${esc(pt.link)}" target="_blank" rel="noopener noreferrer" style="color:#0A84FF; font-size:11px;">Wikipedia ↗</a>` : ''}
      <label style="display:block; margin-top:8px; font-size:11px; color:var(--text-muted,#999);">Tag
        <select id="plan-pop-day" class="admin-input" style="padding:4px 8px; margin-top:2px;">${v.tage.map((d, i) => `<option value="${i}" ${i === day ? 'selected' : ''}>Tag ${i + 1} · ${esc(d.titel || (d.ziel && d.ziel.name) || '')}</option>`).join('')}</select></label>
      <button type="button" style="${btn}" onclick="AdminApp.planPtAdd('stop')">＋ Als Zwischenziel</button>
      <button type="button" style="${btn}" onclick="AdminApp.planPtAdd('tag')">＋ Neues Tagesziel danach (neuer Tag)</button>
      <button type="button" style="${btn}" onclick="AdminApp.planPtAdd('ziel')">⇄ Tagesziel dieses Tages hierher</button>
    </div>`;
    MapEngine.popup(pt.coords, html);
    if (lookup && !pt.name) reverseName(pt.coords).then(n => { if (planUi.pt && planUi.pt.coords === pt.coords) { planUi.pt.name = n; const el = document.getElementById('plan-pop-name'); if (el) el.textContent = n; } });
  }
  function planPtAdd(kind) {
    const v = planState().vorschlag, pt = planUi.pt;
    if (!v || !pt) return;
    const sel = document.getElementById('plan-pop-day');
    const day = sel ? +sel.value : (planUi.open ?? 0);
    const ort = { name: pt.name || 'Punkt', coords: pt.coords };
    MapEngine.closePopup();
    if (kind === 'stop') return planApplyOrt({ day, what: 'stop', art: pt.art || 'ort' }, ort);
    if (kind === 'ziel') return planApplyOrt({ day, what: 'ziel' }, ort);
    // neuer Tag nach «day» mit Ziel hier; der bisherige Folgetag startet dann hier
    v.tage.splice(day + 1, 0, { id: uid(), titel: `Nach ${ort.name}`, ziel: ort, zwischen: [], kiKm: 0, fahrzeit: '', highlights: [], aktivitaeten: [], uebernachtung: '', notiz: '' });
    planUi.open = day + 1;
    planChanged(day + 1);
  }
  function planAlt(i, k) {
    const d = planState().vorschlag.tage[i];
    if (!d || !d.alts || !d.alts[k]) return;
    d.altIdx = k; d.route = d.alts[k].coords; d.routeKm = d.alts[k].km; d.routeMin = d.alts[k].min;
    planUi.open = i;
    markChanged(); renderPlanner(); drawPlanMap(false);
  }

  /* ---- POIs: Suche im Kartenausschnitt (Nominatim) und Sehenswürdigkeiten (OpenStreetMap über Overpass) ---- */
  const SIGHT_ICON = { attraction: '⭐', viewpoint: '📸', museum: '🏛️', castle: '🏰', ruins: '🏚️', monument: '🗿', archaeological_site: '🏺', memorial: '🪦',
    peak: '⛰️', waterfall: '💧', glacier: '🧊', cave_entrance: '🕳️', beach: '🏖️', church: '⛪', fort: '🏰', zoo: '🦁', theme_park: '🎢' };
  const SIGHT_LABEL = { attraction: 'Sehenswürdigkeit', viewpoint: 'Aussichtspunkt', museum: 'Museum', castle: 'Burg / Schloss', ruins: 'Ruine', monument: 'Denkmal',
    archaeological_site: 'Archäologische Stätte', memorial: 'Gedenkstätte', peak: 'Gipfel', waterfall: 'Wasserfall', glacier: 'Gletscher', cave_entrance: 'Höhle', beach: 'Strand', fort: 'Festung', zoo: 'Zoo', theme_park: 'Freizeitpark' };
  function drawPoiLayer() {
    const items = [];
    const toItem = (p, found) => ({ id: 'poi-' + p.id, coords: p.coords, icon: found ? '📌' : (SIGHT_ICON[p.kind] || '⭐'), cls: 'pin-poi' + (found ? ' pin-poi-found' : ''),
      badge: found ? 'Suchtreffer' : (SIGHT_LABEL[p.kind] || 'Sehenswürdigkeit'), title: p.name, sub: 'Antippen zum Hinzufügen', onclick: () => planMenu({ name: p.name, coords: p.coords, typ: p.typ || SIGHT_LABEL[p.kind] || '', link: p.link, art: p.art }) });
    planUi.pois.forEach(p => items.push(toItem(p, true)));
    if (planUi.sights) planUi.sightList.forEach(p => items.push(toItem(p, false)));
    MapEngine.mountLayer('poi', items);
  }
  async function planPoiSearch() {
    const inp = $('plan-poi-q'), q = inp && inp.value.trim();
    if (!q) return showToast('Bitte einen Suchbegriff eingeben, z. B. «Museum», «Crêperie» oder «Aussicht».');
    const b = MapEngine.viewBounds();
    const url = 'https://nominatim.openstreetmap.org/search?format=jsonv2&limit=15&addressdetails=0&q=' + encodeURIComponent(q) +
      (b ? `&viewbox=${b.w},${b.n},${b.e},${b.s}&bounded=1` : '');
    try {
      const j = await (await fetch(url, { headers: { 'Accept-Language': 'de' } })).json();
      planUi.pois = j.map(x => ({ id: x.osm_type + x.osm_id, name: x.name || x.display_name.split(',')[0], coords: [Math.round(+x.lon * 1e5) / 1e5, Math.round(+x.lat * 1e5) / 1e5], typ: x.type ? x.type.replace(/_/g, ' ') : '', art: 'attraktion' }));
      renderPlanner(); drawPoiLayer();
      if (!planUi.pois.length) showToast(`Keine Treffer für «${q}» im Kartenausschnitt. Karte verschieben oder herauszoomen.`);
      else MapEngine.fitPts(planUi.pois.map(p => p.coords), 14);
    } catch (e) { showToast('Suche nicht erreichbar: ' + e.message); }
  }
  let sightTimer = null, sightBusy = false;
  async function loadSights() {
    if (!planUi.sights || sightBusy) return;
    const b = MapEngine.viewBounds();
    if (!b) return;
    if (b.z < 8) { planUi.sightList = []; drawPoiLayer(); const el = $('plan-sight-info'); if (el) el.textContent = 'Zum Einblenden näher heranzoomen.'; return; }
    sightBusy = true;
    const bb = `${b.s.toFixed(4)},${b.w.toFixed(4)},${b.n.toFixed(4)},${b.e.toFixed(4)}`;
    const q = `[out:json][timeout:25];(
      nwr["tourism"~"^(attraction|viewpoint|museum|zoo|theme_park)$"]["name"](${bb});
      nwr["historic"~"^(castle|ruins|monument|archaeological_site|fort)$"]["name"](${bb});
      nwr["historic"="memorial"]["name"]["wikidata"](${bb});
      nwr["natural"~"^(peak|waterfall|glacier|cave_entrance|beach)$"]["name"]["wikidata"](${bb});
    );out center tags 400;`;
    try {
      const r = await fetch('https://overpass-api.de/api/interpreter', { method: 'POST', body: 'data=' + encodeURIComponent(q) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      const list = j.elements.map(e => {
        const t = e.tags || {}, lat = e.lat ?? (e.center && e.center.lat), lon = e.lon ?? (e.center && e.center.lon);
        const kind = t.tourism && SIGHT_ICON[t.tourism] ? t.tourism : t.historic && SIGHT_ICON[t.historic] ? t.historic : t.natural || 'attraction';
        const wp = String(t.wikipedia || '').match(/^([a-z-]+):(.+)$/);
        return { id: e.type + e.id, name: t['name:de'] || t.name, coords: [Math.round(lon * 1e5) / 1e5, Math.round(lat * 1e5) / 1e5], kind,
          art: kind === 'viewpoint' ? 'aussicht' : ['peak', 'waterfall', 'glacier', 'cave_entrance', 'beach'].includes(kind) ? 'natur' : 'attraktion',
          link: wp ? `https://${wp[1]}.wikipedia.org/wiki/${encodeURIComponent(wp[2].replace(/ /g, '_'))}` : '', rank: (t.wikidata ? 2 : 0) + (t.wikipedia ? 1 : 0) };
      }).filter(p => p.name && Number.isFinite(p.coords[0]) && Number.isFinite(p.coords[1]));
      // bekannte zuerst (Wikidata/Wikipedia), höchstens 120
      list.sort((a, b2) => b2.rank - a.rank);
      planUi.sightList = list.slice(0, 120);
      drawPoiLayer();
      const el = $('plan-sight-info'); if (el) el.textContent = `${planUi.sightList.length} Sehenswürdigkeiten im Ausschnitt (© OpenStreetMap-Mitwirkende).`;
    } catch (e) {
      const el = $('plan-sight-info'); if (el) el.textContent = 'Sehenswürdigkeiten gerade nicht abrufbar (Overpass): ' + e.message;
    } finally { sightBusy = false; }
  }
  MapEngine.onPlanMove = () => { if (!planUi.sights) return; clearTimeout(sightTimer); sightTimer = setTimeout(loadSights, 700); };

  /* ---- Import und Export: Google Maps (Routenlink), GPX, KML ---- */
  const GM_MODE = { car: 'driving', bike: 'bicycling', foot: 'walking' };
  function gmTravel() { const p = (PLAN_MITTEL[planState().wunsch.mittel] || PLAN_MITTEL.auto)[2]; return p ? GM_MODE[p] : 'transit'; }
  const ll = o => `${o.coords[1]},${o.coords[0]}`;
  // Ein Tag als Google-Maps-Route (offizielles URL-Schema, bis 9 Zwischenpunkte)
  function gmDayUrl(i) {
    const v = planState().vorschlag, pts = dayPoints(v, i);
    if (pts.length < 2) return '';
    const mid = pts.slice(1, -1).slice(0, 9);
    return `https://www.google.com/maps/dir/?api=1&origin=${ll(pts[0])}&destination=${ll(pts[pts.length - 1])}${mid.length ? '&waypoints=' + mid.map(ll).join('%7C') : ''}&travelmode=${gmTravel()}`;
  }
  // Ganze Reise: Start und Tagesziele (Google Maps nimmt höchstens 10 Punkte; bei mehr Tagen je Teilstrecke ein Link)
  function gmTripUrls() {
    const v = planState().vorschlag;
    const pts = [v.start, ...v.tage.map(d => d.ziel)].filter(x => x && x.coords)
      .filter((p, k, a) => !k || distM(p.coords, a[k - 1].coords) > 50);
    const out = [];
    for (let k = 0; k < pts.length - 1; k += 9) {
      const part = pts.slice(k, k + 10);
      if (part.length > 1) out.push(`https://www.google.com/maps/dir/${part.map(ll).join('/')}/`);
    }
    return out;
  }
  function download(name, text, type) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type }));
    a.download = name; a.click();
  }
  function planKml() {
    const v = planState().vorschlag;
    if (!v) return;
    const x = s2 => String(s2 ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const pm = (o, n, d2) => `<Placemark><name>${x(n)}</name>${d2 ? `<description>${x(d2)}</description>` : ''}<Point><coordinates>${o.coords[0]},${o.coords[1]},0</coordinates></Point></Placemark>`;
    const days = v.tage.map((d, i) => {
      const pts = d.route && d.route.length > 1 ? d.route : dayPoints(v, i).map(o => o.coords);
      return `<Folder><name>${x(`Tag ${i + 1}: ${d.titel}`)}</name>
<Placemark><name>${x(`Route Tag ${i + 1}`)}</name><styleUrl>#r${i % PLAN_COLORS.length}</styleUrl><LineString><tessellate>1</tessellate><coordinates>${pts.map(c => c.join(',') + ',0').join(' ')}</coordinates></LineString></Placemark>
${(d.zwischen || []).filter(z => z.art !== 'via').map(z => pm(z, z.name, `Zwischenziel Tag ${i + 1}`)).join('')}${d.ziel ? pm(d.ziel, `Tag ${i + 1}: ${d.ziel.name}`, d.notiz) : ''}</Folder>`;
    });
    const styles = PLAN_COLORS.map((c, k) => `<Style id="r${k}"><LineStyle><color>ff${c.slice(5, 7)}${c.slice(3, 5)}${c.slice(1, 3)}</color><width>4</width></LineStyle></Style>`).join('');
    download(`Planung_${TRIP.id}.kml`, `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2"><Document><name>${x(v.titel)}</name>${styles}${v.start ? pm(v.start, 'Start: ' + v.start.name) : ''}${days.join('')}</Document></kml>`, 'application/vnd.google-earth.kml+xml');
  }

  // Import: Google-Maps-Routenlink (Koordinaten oder Ortsnamen) oder GPX/KML (Spuren werden Tage, Punkte Ziele)
  async function parseGmUrl(u) {
    let url;
    try { url = new URL(u.trim()); } catch (e) { throw new Error('Das ist kein gültiger Link.'); }
    if (/goo\.gl|maps\.app/.test(url.hostname)) throw new Error('Kurzlinks (maps.app.goo.gl) kann der Browser nicht auflösen. Den Link in Google Maps öffnen und die lange Adresse aus der Adresszeile einfügen.');
    const names = [];
    if (url.searchParams.get('api') === '1') {
      [url.searchParams.get('origin'), ...(url.searchParams.get('waypoints') || '').split('|'), url.searchParams.get('destination')].forEach(p => { if (p) names.push(p); });
    } else {
      const m = url.pathname.match(/\/maps\/dir\/(.+)/);
      if (!m) throw new Error('Kein Routenlink. In Google Maps eine Route mit «Route» erstellen und den Link teilen.');
      m[1].split('/').forEach(seg => { const t = decodeURIComponent(seg.replace(/\+/g, ' ')).trim(); if (t && !t.startsWith('@') && !t.startsWith('data=') && t !== 'am=t') names.push(t); });
    }
    // exakte Koordinaten stehen oft im data-Teil: !1d<lon>!2d<lat> je Punkt
    const dataCoords = [...u.matchAll(/!1d(-?\d+\.\d+)!2d(-?\d+\.\d+)/g)].map(m2 => [+m2[1], +m2[2]]);
    const out = [];
    for (let k = 0; k < names.length; k++) {
      const n = names[k], cm = n.match(/^(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)$/);
      if (cm) { const c = [Math.round(+cm[2] * 1e5) / 1e5, Math.round(+cm[1] * 1e5) / 1e5]; out.push({ name: await reverseName(c), coords: c }); continue; }
      const label = n.split(',')[0].trim();
      if (dataCoords.length === names.length) { const c = dataCoords[k].map(z => Math.round(z * 1e5) / 1e5); out.push({ name: label, coords: c }); continue; }
      const g = await geocode(n).catch(() => null);
      if (g) out.push({ name: label || g.name, coords: g.coords });
      await new Promise(r2 => setTimeout(r2, 1100)); // Nominatim: höchstens 1 Anfrage pro Sekunde
    }
    if (out.length < 2) throw new Error('Im Link wurden weniger als zwei Orte gefunden.');
    return { points: out, tracks: [] };
  }
  function parseGeoFile(text, name) {
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    if (doc.querySelector('parsererror')) throw new Error('Die Datei ist kein gültiges XML.');
    const num = (el, a) => Math.round(parseFloat(el.getAttribute(a)) * 1e5) / 1e5;
    const txt = (el, sel) => { const n = el.querySelector(sel); return n ? n.textContent.trim() : ''; };
    const tracks = [], points = [];
    if (/\.kml$/i.test(name) || doc.documentElement.nodeName === 'kml') {
      const parseCoords = s2 => s2.trim().split(/\s+/).map(t => t.split(',').map(Number)).filter(c => c.length >= 2 && Number.isFinite(c[0]) && Number.isFinite(c[1])).map(c => [Math.round(c[0] * 1e5) / 1e5, Math.round(c[1] * 1e5) / 1e5]);
      doc.querySelectorAll('Placemark').forEach(p => {
        const nm = txt(p, 'name');
        // Name der Spur: der des umgebenden Ordners (so exportiert der Planer die Tage), sonst der des Placemarks
        const fo = p.parentElement && p.parentElement.nodeName === 'Folder' ? [...p.parentElement.children].find(c => c.nodeName === 'name') : null;
        p.querySelectorAll('LineString > coordinates').forEach(c => { const cs = parseCoords(c.textContent); if (cs.length > 1) tracks.push({ name: fo ? fo.textContent.trim() : nm, coords: cs }); });
        p.querySelectorAll('Point > coordinates').forEach(c => { const cs = parseCoords(c.textContent); if (cs[0]) points.push({ name: nm || 'Punkt', coords: cs[0] }); });
      });
    } else {
      doc.querySelectorAll('trk').forEach(t => {
        const cs = [...t.querySelectorAll('trkpt')].map(p => [num(p, 'lon'), num(p, 'lat')]);
        if (cs.length > 1) tracks.push({ name: txt(t, 'name'), coords: cs });
      });
      doc.querySelectorAll('rte').forEach(r2 => {
        const pts = [...r2.querySelectorAll('rtept')].map(p => ({ name: txt(p, 'name') || 'Punkt', coords: [num(p, 'lon'), num(p, 'lat')] }));
        pts.forEach(p => points.push(p));
      });
      doc.querySelectorAll('gpx > wpt').forEach(p => points.push({ name: txt(p, 'name') || 'Punkt', coords: [num(p, 'lon'), num(p, 'lat')] }));
    }
    if (!tracks.length && points.length < 2) throw new Error('In der Datei sind keine Spuren und weniger als zwei Punkte.');
    return { points, tracks };
  }
  function trackKm(cs) { return Math.round(cs.slice(1).reduce((a, c, k) => a + distM(cs[k], c), 0) / 1000); }
  // Übernehmen: neuer Plan (Spur = Tag bzw. Punkt = Tagesziel) oder als Zwischenziele in einen Tag
  async function applyImport(data, mode, day) {
    const p = planState();
    if (mode === 'zwischen' && p.vorschlag) {
      const d = p.vorschlag.tage[day];
      const pts = data.points.length ? data.points : data.tracks.flatMap(t => [{ name: t.name || 'Punkt', coords: t.coords[t.coords.length - 1] }]);
      pts.forEach(o => planApplyOrt({ day, what: 'stop', art: 'ort' }, o));
      return showToast(`${pts.length} Zwischenziele in Tag ${day + 1} übernommen.`);
    }
    if (p.vorschlag && !confirm('Den bisherigen Plan durch den Import ersetzen?')) return;
    let v;
    if (data.tracks.length) {
      const first = data.tracks[0].coords[0];
      v = { titel: 'Importierte Route', zusammenfassung: `${data.tracks.length} ${data.tracks.length === 1 ? 'Spur' : 'Spuren'} importiert.`, start: { name: await reverseName(first), coords: first }, tage: [] };
      const clean = n => String(n || '').replace(/^(Start|Tag \d+)\s*:\s*/i, '').trim();
      const startPt = data.points.find(o => distM(o.coords, first) < 300);
      if (startPt) v.start.name = clean(startPt.name) || v.start.name;
      for (const t of data.tracks) {
        const beg = t.coords[0], end = t.coords[t.coords.length - 1];
        const route = thin(t.coords, 400);
        // Punkte der Datei entlang dieser Spur werden ihre Zwischenziele, ein Punkt am Ende benennt das Tagesziel
        const near = data.points.filter(o => route.some(c => distM(c, o.coords) < 1500) && distM(o.coords, end) > 300 && distM(o.coords, beg) > 300)
          .map(o => ({ ...o, name: clean(o.name) || o.name }));
        const endPt = data.points.find(o => distM(o.coords, end) < 300);
        v.tage.push({ id: uid(), titel: clean(t.name) || `Tag ${v.tage.length + 1}`, ziel: { name: (endPt && clean(endPt.name)) || await reverseName(end), coords: end },
          zwischen: near.map(o => ({ id: uid(), art: 'ort', ...o })), kiKm: trackKm(t.coords), fahrzeit: '', highlights: [], aktivitaeten: [], uebernachtung: '', notiz: '',
          route, routeKm: trackKm(t.coords), routeMin: null, importiert: true });
      }
    } else {
      const [s0, ...rest] = data.points;
      v = { titel: 'Importierte Route', zusammenfassung: `${data.points.length} Orte importiert; jeder Ort nach dem Start ist ein Tagesziel.`, start: s0,
        tage: rest.map(o => ({ id: uid(), titel: o.name, ziel: o, zwischen: [], kiKm: 0, fahrzeit: '', highlights: [], aktivitaeten: [], uebernachtung: '', notiz: '' })) };
    }
    p.vorschlag = v; p.stand = new Date().toISOString();
    planUi.tab = 'plan'; planUi.open = 0;
    markChanged(); renderPlanner(); drawPlanMap(true);
    // importierte Spuren behalten ihre Linie; nur reine Punkte werden geroutet
    if (!data.tracks.length) planRouteAll();
    showToast(`Import: ${v.tage.length} ${v.tage.length === 1 ? 'Tag' : 'Tage'}.`);
  }
  async function planImport() {
    const p = planState();
    const mode = ($('plan-imp-mode') || {}).value || 'neu';
    const day = +(($('plan-imp-day') || {}).value || 0);
    const link = (($('plan-imp-link') || {}).value || '').trim();
    const file = ($('plan-imp-file') || {}).files && $('plan-imp-file').files[0];
    if (!link && !file) return showToast('Bitte einen Google-Maps-Link einfügen oder eine GPX/KML-Datei wählen.');
    planUi.importing = true; renderPlanner();
    try {
      const data = file ? parseGeoFile(await file.text(), file.name) : await parseGmUrl(link);
      await applyImport(data, p.vorschlag ? mode : 'neu', day);
    } catch (e) { showToast('Import fehlgeschlagen: ' + e.message); }
    finally { planUi.importing = false; renderPlanner(); }
  }

  function planGpx() {
    const v = planState().vorschlag;
    if (!v) return;
    const x = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const wpt = (o, t) => `<wpt lat="${o.coords[1]}" lon="${o.coords[0]}"><name>${x(o.name)}</name>${t ? `<type>${x(t)}</type>` : ''}</wpt>`;
    const w = [v.start && wpt(v.start, 'Start'), ...v.tage.flatMap((d, i) => [...(d.zwischen || []).map(z => wpt(z, `Tag ${i + 1}`)), d.ziel && wpt(d.ziel, `Ziel Tag ${i + 1}`)])].filter(Boolean);
    const trk = v.tage.map((d, i) => {
      const pts = d.route && d.route.length > 1 ? d.route : dayPoints(v, i).map(o => o.coords);
      return `<trk><name>${x(`Tag ${i + 1}: ${d.titel}`)}</name><trkseg>${pts.map(c => `<trkpt lat="${c[1]}" lon="${c[0]}"/>`).join('')}</trkseg></trk>`;
    });
    const gpx = `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="${x(TRIP.title)}" xmlns="http://www.topografix.com/GPX/1/1"><metadata><name>${x(v.titel)}</name></metadata>${w.join('')}${trk.join('')}</gpx>`;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([gpx], { type: 'application/gpx+xml' }));
    a.download = `Planung_${TRIP.id}.gpx`;
    a.click();
  }

  function fmtMin(m) { if (!m) return ''; const h = Math.floor(m / 60), r = m % 60; return h ? `${h} h ${String(r).padStart(2, '0')}` : `${r} min`; }
  function planDate(i) {
    const w = planState().wunsch;
    if (!w.von) return '';
    const d = new Date(w.von + 'T12:00:00'); d.setDate(d.getDate() + i);
    return `${String(d.getDate()).padStart(2, '0')}.${String(d.getMonth() + 1).padStart(2, '0')}.`;
  }
  // Karte «Import und Export»: Google Maps (Link), GPX, KML
  function planIoHtml(v) {
    const small = 'px-2 py-1 rounded-full text-[11px] font-semibold';
    const gm = v ? gmTripUrls() : [];
    const exp = v ? `
        <div class="text-[11px] font-semibold" style="color:var(--text-muted);">Export</div>
        <div class="flex flex-wrap gap-1.5">
          ${gm.map((u, k) => `<a href="${esc(u)}" target="_blank" rel="noopener noreferrer" class="${small}" style="background:var(--pill-res-bg);">🗺️ Google Maps${gm.length > 1 ? ` ${k + 1}/${gm.length}` : ' (ganze Reise)'}</a>`).join('')}
          <button type="button" onclick="AdminApp.planGpx()" class="${small}" style="background:var(--pill-res-bg);">⇩ GPX</button>
          <button type="button" onclick="AdminApp.planKml()" class="${small}" style="background:var(--pill-res-bg);">⇩ KML</button>
          <button type="button" onclick="AdminApp.planCopyLinks()" class="${small}" style="background:var(--pill-res-bg);">⧉ Links kopieren</button>
        </div>
        <p class="text-[10px] leading-snug" style="color:var(--text-muted);">Google Maps nimmt höchstens 10 Punkte pro Link; jeder Tag hat zusätzlich einen eigenen Link mit seinen Zwischenzielen. GPX für Navi, Calimoto, Kurviger, Komoot; KML für Google My Maps und Google Earth.</p>` : '';
    return `
      <details class="rounded-xl" style="background:var(--surface-elevated); border:1px solid var(--hairline);" ${planUi.ioOpen ? 'open' : ''} ontoggle="AdminApp.planUiKeep('ioOpen', this.open)">
        <summary class="p-2.5 text-[12px] font-semibold cursor-pointer">⇅ Import und Export (Google Maps, GPX, KML)</summary>
        <div class="px-3 pb-3 space-y-2 text-[12px]">
          ${exp}
          <div class="text-[11px] font-semibold pt-1" style="color:var(--text-muted);">Import</div>
          <input id="plan-imp-link" placeholder="Google-Maps-Routenlink (https://www.google.com/maps/dir/…)" class="admin-input" style="padding:5px 9px;" />
          <div class="flex items-center gap-2"><span class="text-[11px]" style="color:var(--text-muted);">oder Datei</span><input id="plan-imp-file" type="file" accept=".gpx,.kml,application/gpx+xml,application/vnd.google-earth.kml+xml" class="text-[11px] min-w-0 flex-1" /></div>
          ${v ? `<div class="flex gap-1.5">
            <select id="plan-imp-mode" class="admin-input" style="padding:4px 8px;"><option value="neu">als neuen Plan</option><option value="zwischen">als Zwischenziele in</option></select>
            <select id="plan-imp-day" class="admin-input" style="padding:4px 8px;">${v.tage.map((d, i) => `<option value="${i}" ${planUi.open === i ? 'selected' : ''}>Tag ${i + 1}</option>`).join('')}</select>
          </div>` : ''}
          <button type="button" onclick="AdminApp.planImport()" class="admin-btn" ${planUi.importing ? 'disabled' : ''}>${planUi.importing ? '⏳ Importiert …' : '⇧ Importieren'}</button>
          <p class="text-[10px] leading-snug" style="color:var(--text-muted);">Google Maps: Route planen, «Teilen» und den Link einfügen. Kurzlinks (maps.app.goo.gl) zuerst im Browser öffnen und die lange Adresse kopieren. Aus einem Link wird jeder Ort nach dem Start ein Tagesziel; aus GPX/KML wird jede Spur ein Tag, mit ihrer Linienführung.</p>
        </div>
      </details>`;
  }
  // Karte «Auf der Karte»: Hinweise, POI-Suche im Ausschnitt, Sehenswürdigkeiten einblenden
  function planMapToolsHtml() {
    const small = 'px-2 py-1 rounded-full text-[11px] font-semibold';
    return `
      <div class="p-2.5 rounded-xl space-y-2 text-[12px]" style="background:var(--surface-elevated); border:1px solid var(--hairline);">
        <div class="text-[12px] font-semibold">✋ Auf der Karte bearbeiten</div>
        <p class="text-[11px] leading-snug" style="color:var(--text-muted);">Start, Tagesziele und Zwischenziele ziehen. Auf die Route tippen setzt einen Wegpunkt ◦, mit dem sich die Strecke verschieben lässt. Tippen daneben öffnet ein Menü: Zwischenziel, neues Tagesziel oder Tagesziel ersetzen. Graue Linien sind Varianten: antippen zum Wählen.</p>
        <div class="flex gap-1"><input id="plan-poi-q" placeholder="POI im Kartenausschnitt suchen (z. B. Museum, Crêperie)" class="admin-input flex-1" style="padding:5px 9px;" onkeydown="if(event.key==='Enter')AdminApp.planPoiSearch()" />
          <button type="button" onclick="AdminApp.planPoiSearch()" class="${small}" style="background:var(--pill-res-bg);">🔎</button>
          ${planUi.pois.length ? `<button type="button" onclick="AdminApp.planPoiClear()" class="${small}" style="background:var(--pill-res-bg);" title="Treffer ausblenden">✕</button>` : ''}</div>
        ${planUi.pois.length ? `<div class="space-y-0.5 max-h-40 overflow-y-auto">${planUi.pois.map((p, k) => `<button type="button" onclick="AdminApp.planPoiOpen(${k})" class="w-full text-left flex gap-1.5 py-0.5"><span>📌</span><span class="flex-1 min-w-0 truncate">${esc(p.name)}</span><span class="text-[10px] shrink-0" style="color:var(--text-muted);">${esc(p.typ)}</span></button>`).join('')}</div>` : ''}
        <label class="flex items-center gap-2 text-[12px]"><input type="checkbox" ${planUi.sights ? 'checked' : ''} onchange="AdminApp.planSights(this.checked)" /> ⭐ Sehenswürdigkeiten einblenden</label>
        <div id="plan-sight-info" class="text-[10px]" style="color:var(--text-muted);">${planUi.sights ? (planUi.sightList.length ? `${planUi.sightList.length} Sehenswürdigkeiten im Ausschnitt (© OpenStreetMap-Mitwirkende).` : 'Lädt …') : 'Museen, Burgen, Aussichtspunkte, Wasserfälle u. a. aus OpenStreetMap, im aktuellen Kartenausschnitt.'}</div>
      </div>`;
  }
  function planerHtml() {
    const p = planState(), w = p.wunsch, v = p.vorschlag;
    const pill = (on, label, click) => `<button type="button" onclick="${click}" class="px-2.5 py-1 rounded-full text-[11px] font-semibold ${on ? 'bg-[#0A84FF] text-white' : ''}" style="${on ? '' : 'background:var(--pill-res-bg);'}">${label}</button>`;
    const lab = 'text-xs block';
    const inp = (key, val, ph, type = 'text', extra = '') => `<input type="${type}" value="${esc(val ?? '')}" placeholder="${esc(ph)}" onchange="AdminApp.planSet('${key}', this.value)" class="admin-input mt-1" ${extra} />`;
    const tabs = `<div class="flex gap-1.5">${pill(planUi.tab === 'wunsch', '1 · Wunsch', "AdminApp.planTab('wunsch')")}${pill(planUi.tab === 'plan', `2 · Vorschlag${v ? ` (${v.tage.length} Tage)` : ''}`, "AdminApp.planTab('plan')")}</div>`;
    const keyCard = (!session.bundle.anthropicKey || planUi.keyOpen) ? `
      <div class="p-3 rounded-xl space-y-2" style="background:var(--surface-elevated); border:1px solid var(--hairline);">
        <div class="text-xs font-semibold">Claude-API-Schlüssel</div>
        <p class="text-[11px] leading-snug" style="color:var(--text-muted);">Für die Vorschläge braucht es einen eigenen Schlüssel aus der Claude Console (console.anthropic.com → API Keys). Er wird verschlüsselt im Admin-Bündel gespeichert und nur von diesem Browser direkt an die Claude-API geschickt. Ein Vorschlag kostet je nach Länge etwa 0.20–1 USD (Modell Claude Opus 5.5).</p>
        <div class="flex gap-2"><input id="plan-key" type="password" autocomplete="off" placeholder="sk-ant-…" class="admin-input" /><button type="button" onclick="AdminApp.planKey(document.getElementById('plan-key').value)" class="admin-btn">Speichern</button></div>
        ${session.bundle.anthropicKey ? `<button type="button" onclick="AdminApp.planKey('')" class="text-[11px] text-[#ff453a]">Schlüssel entfernen</button>` : ''}
      </div>` : `<button type="button" onclick="AdminApp.planUiSet('keyOpen', true)" class="text-[11px]" style="color:var(--text-muted);">🔑 API-Schlüssel hinterlegt · ändern</button>`;
    let body;
    if (planUi.tab === 'wunsch') {
      body = `
        <div class="space-y-3">
          <div><span class="${lab}" style="color:var(--text-muted);">Reiseart</span><div class="flex flex-wrap gap-1.5 mt-1">${Object.entries(PLAN_ART).map(([k, l]) => pill(w.art === k, l, `AdminApp.planSet('art','${k}')`)).join('')}</div></div>
          <div><span class="${lab}" style="color:var(--text-muted);">Verkehrsmittel</span><div class="flex flex-wrap gap-1.5 mt-1">${Object.entries(PLAN_MITTEL).map(([k, m]) => pill(w.mittel === k, `${m[0]} ${m[1]}`, `AdminApp.planSet('mittel','${k}')`)).join('')}</div></div>
          <div class="grid grid-cols-2 gap-2">
            <label class="${lab} ${w.art === 'oneway' ? '' : 'col-span-2'}" style="color:var(--text-muted);">${w.art === 'stern' ? 'Standort' : 'Start'}${inp('start', w.start, 'z. B. Zürich')}</label>
            ${w.art === 'oneway' ? `<label class="${lab}" style="color:var(--text-muted);">Ziel${inp('ziel', w.ziel, 'z. B. Lissabon')}</label>` : ''}
            <label class="${lab}" style="color:var(--text-muted);">Beginn${inp('von', w.von, '', 'date')}</label>
            <label class="${lab}" style="color:var(--text-muted);">Tage${inp('tage', w.tage, '7', 'number', 'min="1" max="60"')}</label>
            <label class="${lab}" style="color:var(--text-muted);">Höchstens km pro Tag${inp('tagesKm', w.tagesKm, 'egal', 'number', 'min="0" step="10"')}</label>
            <label class="${lab}" style="color:var(--text-muted);">Personen${inp('personen', w.personen, '2', 'number', 'min="1" max="30"')}</label>
          </div>
          <div><span class="${lab}" style="color:var(--text-muted);">Tempo</span><div class="flex flex-wrap gap-1.5 mt-1">${Object.entries(PLAN_TEMPO).map(([k, l]) => pill(w.tempo === k, l, `AdminApp.planSet('tempo','${k}')`)).join('')}</div></div>
          <label class="${lab}" style="color:var(--text-muted);">Ziele und Regionen<textarea rows="2" onchange="AdminApp.planSet('regionen', this.value)" class="admin-input mt-1" placeholder="z. B. Normandie, Bretagne, Côte de Granit Rose">${esc(w.regionen)}</textarea></label>
          <div><span class="${lab}" style="color:var(--text-muted);">Aktivitäten</span><div class="flex flex-wrap gap-1.5 mt-1">${PLAN_AKT.map(a => pill((w.aktivitaeten || []).includes(a), esc(a), `AdminApp.planAkt(${esc(JSON.stringify(a))})`)).join('')}</div></div>
          <label class="${lab}" style="color:var(--text-muted);">Attraktionen, die wir sehen wollen<textarea rows="2" onchange="AdminApp.planSet('attraktionen', this.value)" class="admin-input mt-1" placeholder="z. B. Mont-Saint-Michel, Étretat, Carnac">${esc(w.attraktionen)}</textarea></label>
          <div><span class="${lab}" style="color:var(--text-muted);">Unterkunft</span><div class="flex flex-wrap gap-1.5 mt-1">${Object.entries(PLAN_UNTERKUNFT).map(([k, l]) => pill(w.unterkunft === k, esc(l), `AdminApp.planSet('unterkunft','${k}')`)).join('')}</div></div>
          <label class="${lab}" style="color:var(--text-muted);">Weitere Wünsche<textarea rows="2" onchange="AdminApp.planSet('hinweise', this.value)" class="admin-input mt-1" placeholder="z. B. keine Autobahn, ein Ruhetag pro Woche, Fähre erlaubt">${esc(w.hinweise)}</textarea></label>
          ${keyCard}
          <div class="flex items-center gap-2">
            <button type="button" onclick="AdminApp.planAi()" class="admin-btn" ${planUi.busy ? 'disabled' : ''}>${planUi.busy ? '⏳ Claude plant …' : v ? '✨ Neu vorschlagen' : '✨ Vorschlag erstellen'}</button>
            <span id="plan-progress" class="text-[11px]" style="color:var(--text-muted);">${planUi.busy ? 'Denkt nach … (das dauert meist 1–3 Minuten)' : ''}</span>
          </div>
        </div>`;
    } else if (!v) {
      body = `<div class="space-y-3"><p class="text-xs" style="color:var(--text-muted);">Noch kein Vorschlag. Unter «1 · Wunsch» die Reise beschreiben und «✨ Vorschlag erstellen», oder eine Route aus Google Maps, GPX oder KML importieren.</p>${planIoHtml(null)}</div>`;
    } else {
      const totKm = v.tage.reduce((a, d) => a + (d.routeKm ?? d.kiKm ?? 0), 0);
      const totMin = v.tage.reduce((a, d) => a + (d.routeMin || 0), 0);
      const small = 'px-2 py-1 rounded-full text-[11px] font-semibold';
      body = `
        <div class="space-y-3">
          <div>
            <div class="text-sm font-semibold">${esc(v.titel)}</div>
            <p class="text-[12px] leading-snug mt-1" style="color:var(--text-muted);">${esc(v.zusammenfassung)}</p>
            <p class="text-[11px] mt-1" style="color:var(--text-muted);">${v.tage.length} Tage · ${totKm.toLocaleString('de-CH')} km${totMin ? ' · ' + fmtMin(totMin) + ' unterwegs' : ''} · ${(PLAN_MITTEL[w.mittel] || [])[0] || ''} ${esc((PLAN_MITTEL[w.mittel] || [])[1] || '')}${planUi.routing ? ' · <span class="text-[#FF9F0A]">berechnet Routen …</span>' : ''}</p>
          </div>
          <div class="flex flex-wrap gap-1.5">
            <button type="button" onclick="AdminApp.planRouteAll()" class="${small}" style="background:var(--pill-res-bg);" ${planUi.routing ? 'disabled' : ''}>🛣️ Routen neu berechnen</button>
            <button type="button" onclick="AdminApp.planFit()" class="${small}" style="background:var(--pill-res-bg);">🗺️ Ganze Reise</button>
          </div>
          ${planMapToolsHtml()}
          ${planIoHtml(v)}
          <div class="p-2.5 rounded-xl text-[12px] flex items-center justify-between gap-2" style="background:var(--surface-elevated); border:1px solid var(--hairline);">
            <span class="min-w-0 truncate">🏁 <b>${esc(v.start ? v.start.name : 'Start fehlt')}</b></span>
            <span class="flex gap-1 shrink-0"><input id="plan-q-start-0" placeholder="Ort" class="admin-input" style="width:110px; padding:4px 8px;" /><button type="button" onclick="AdminApp.planSearch(0,'start')" class="${small}" style="background:var(--pill-res-bg);">🔎</button><button type="button" onclick="AdminApp.planPick(0,'start')" class="${small}" style="background:var(--pill-res-bg);">📍</button></span>
          </div>
          ${v.tage.map((d, i) => {
            const open = planUi.open === i, c = PLAN_COLORS[i % PLAN_COLORS.length];
            const km = d.routeKm != null ? `${d.routeKm} km${d.routeMin ? ' · ' + fmtMin(d.routeMin) : ''}` : `ca. ${d.kiKm} km`;
            const prev = i ? v.tage[i - 1].ziel : v.start;
            return `
            <div id="plan-day-${i}" class="rounded-xl overflow-hidden" style="background:var(--surface-elevated); border:1px solid ${open ? c : 'var(--hairline)'};">
              <button type="button" onclick="AdminApp.planOpen(${i})" class="w-full text-left p-2.5 flex items-center gap-2">
                <span class="w-6 h-6 rounded-full text-[11px] font-bold text-white flex items-center justify-center shrink-0" style="background:${c};">${i + 1}</span>
                <span class="min-w-0 flex-1"><span class="block text-[13px] font-semibold truncate">${esc(d.titel || 'Tag ' + (i + 1))}</span>
                  <span class="block text-[11px] truncate" style="color:var(--text-muted);">${planDate(i) ? planDate(i) + ' · ' : ''}${esc(prev ? prev.name : '?')} → ${esc(d.ziel ? d.ziel.name : '?')} · ${km}</span></span>
                <span class="text-[11px]" style="color:var(--text-muted);">${open ? '▾' : '▸'}</span>
              </button>
              ${open ? `
              <div class="px-3 pb-3 space-y-2 text-[12px]">
                <input value="${esc(d.titel)}" onchange="AdminApp.planDaySet(${i}, 'titel', this.value)" class="admin-input" placeholder="Titel des Tages" />
                <div class="text-[11px] font-semibold" style="color:var(--text-muted);">Zwischenziele</div>
                ${(d.zwischen || []).map((z, j) => `
                  <div class="flex items-center gap-1.5">
                    <span class="w-5 text-center">${PLAN_STOP_ALL[z.art] || '•'}</span><span class="flex-1 min-w-0 truncate" ${z.art === 'via' ? 'style="color:var(--text-muted);"' : ''}>${esc(z.name)}</span>
                    <button type="button" onclick="AdminApp.planStopMove(${i}, ${j}, -1)" class="${small}" style="background:var(--pill-res-bg);" ${j ? '' : 'disabled'} aria-label="nach oben">↑</button>
                    <button type="button" onclick="AdminApp.planStopMove(${i}, ${j}, 1)" class="${small}" style="background:var(--pill-res-bg);" ${j < d.zwischen.length - 1 ? '' : 'disabled'} aria-label="nach unten">↓</button>
                    <button type="button" onclick="AdminApp.planStopDel(${i}, ${j})" class="${small} text-[#ff453a]" style="background:var(--pill-res-bg);" aria-label="entfernen">✕</button>
                  </div>`).join('') || '<div class="text-[11px]" style="color:var(--text-muted);">keine</div>'}
                <div class="flex gap-1"><input id="plan-q-stop-${i}" placeholder="+ Zwischenziel (Ort, Attraktion)" class="admin-input flex-1" style="padding:5px 9px;" onkeydown="if(event.key==='Enter')AdminApp.planSearch(${i},'stop')" />
                  <button type="button" onclick="AdminApp.planSearch(${i},'stop')" class="${small}" style="background:var(--pill-res-bg);" title="Suchen">🔎</button><button type="button" onclick="AdminApp.planPick(${i},'stop')" class="${small}" style="background:var(--pill-res-bg);" title="Auf der Karte wählen">📍</button></div>
                <div class="text-[11px] font-semibold pt-1" style="color:var(--text-muted);">Tagesziel · Übernachtung</div>
                <div class="flex items-center gap-1"><span class="flex-1 min-w-0 truncate font-semibold">${esc(d.ziel ? d.ziel.name : '–')}</span></div>
                <div class="flex gap-1"><input id="plan-q-ziel-${i}" placeholder="anderes Ziel suchen" class="admin-input flex-1" style="padding:5px 9px;" onkeydown="if(event.key==='Enter')AdminApp.planSearch(${i},'ziel')" />
                  <button type="button" onclick="AdminApp.planSearch(${i},'ziel')" class="${small}" style="background:var(--pill-res-bg);">🔎</button><button type="button" onclick="AdminApp.planPick(${i},'ziel')" class="${small}" style="background:var(--pill-res-bg);">📍</button></div>
                ${d.highlights.length ? `<div class="flex flex-wrap gap-1">${d.highlights.map(h => `<span class="text-[10px] px-2 py-0.5 rounded-full" style="background:var(--pill-res-bg);">${esc(h)}</span>`).join('')}</div>` : ''}
                ${d.aktivitaeten.length ? `<p class="text-[11px]" style="color:var(--text-muted);">🎯 ${esc(d.aktivitaeten.join(' · '))}</p>` : ''}
                ${d.uebernachtung ? `<p class="text-[11px]" style="color:var(--text-muted);">🛏️ ${esc(d.uebernachtung)}</p>` : ''}
                <textarea rows="2" onchange="AdminApp.planDaySet(${i}, 'notiz', this.value)" class="admin-input" placeholder="Notiz">${esc(d.notiz)}</textarea>
                ${d.alts && d.alts.length > 1 ? `<div class="flex flex-wrap items-center gap-1.5"><span class="text-[11px] font-semibold" style="color:var(--text-muted);">Verbindung</span>${d.alts.map((a, k) => `<button type="button" onclick="AdminApp.planAlt(${i}, ${k})" class="${small} ${(d.altIdx || 0) === k ? 'bg-[#0A84FF] text-white' : ''}" style="${(d.altIdx || 0) === k ? '' : 'background:var(--pill-res-bg);'}">${k ? 'Variante ' + k : 'Schnellste'} · ${a.km} km · ${fmtMin(a.min)}</button>`).join('')}</div>` : ''}
                ${d.importiert ? `<p class="text-[10px]" style="color:#FF9F0A;">Linienführung aus dem Import. Ziehen oder «🛣️ Routen neu berechnen» ersetzt sie durch eine berechnete Route.</p>` : ''}
                ${gmDayUrl(i) ? `<a href="${esc(gmDayUrl(i))}" target="_blank" rel="noopener noreferrer" class="inline-block ${small}" style="background:var(--pill-res-bg);">🗺️ Tag ${i + 1} in Google Maps</a>` : ''}
                <p class="text-[10px]" style="color:var(--text-muted);">KI-Schätzung: ${d.kiKm} km${d.fahrzeit ? ' · ' + esc(d.fahrzeit) : ''}${d.routeKm != null ? ` · Route: ${km}` : ''}</p>
                <div class="flex flex-wrap gap-1.5 pt-1">
                  <button type="button" onclick="AdminApp.planDayAdd(${i})" class="${small}" style="background:var(--pill-res-bg);">+ Tag danach</button>
                  <button type="button" onclick="AdminApp.planDayDel(${i})" class="${small} text-[#ff453a]" style="background:var(--pill-res-bg);">🗑 Tag entfernen</button>
                </div>
              </div>` : ''}
            </div>`;
          }).join('')}
          <p class="text-[10px] leading-snug" style="color:var(--text-muted);">Routen: OSRM auf OpenStreetMap-Daten (© OpenStreetMap-Mitwirkende, ODbL); Motorrad und Wohnmobil mit dem Autoprofil, Zug & ÖV als Luftlinie. Fahrzeiten ohne Pausen. Der Plan liegt verschlüsselt im Admin-Bündel.</p>
        </div>`;
    }
    return `<div class="p-5 space-y-4"><div><h2 class="text-xl sm:text-2xl font-semibold tracking-tight">🧭 Reise planen</h2>
      <p class="text-xs mt-1" style="color:var(--text-muted);">Wunsch beschreiben, Claude macht einen Vorschlag, danach Route und Tagesziele hier oder auf der Karte anpassen.</p></div>${tabs}${body}</div>`;
  }
  function openPlanner() {
    if (!requireSession()) return;
    if (appState.activeFilter !== 'plan') { appState.activeFilter = 'plan'; renderFilterBars(); MapEngine.applyFilter('plan'); }
    openDrawer('Planung', planerHtml(), 'Wunsch');
    drawerCtx = { type: 'plan', id: null };
    renderPlanner();
    drawPlanMap(!!planState().vorschlag);
  }
  function renderPlanner() {
    if (drawerCtx.type !== 'plan' || !document.getElementById('photo-drawer').classList.contains('open')) return;
    const sc = document.getElementById('drawer-scroll'), top = sc.scrollTop;
    sc.innerHTML = planerHtml();
    sc.scrollTop = top;
    const v = planState().vorschlag, pos = document.getElementById('drawer-step-pos');
    if (pos) pos.textContent = planUi.tab === 'plan' && v ? (planUi.open != null ? `Tag ${planUi.open + 1}/${v.tage.length}` : `${v.tage.length} Tage`) : 'Wunsch';
  }
  const planApi = {
    openPlanner, planAi, planGpx,
    // Knopf «Routen neu berechnen»: alle Tage, auch importierte Spuren
    planRouteAll() { const v = planState().vorschlag; if (v) planRouteAll(v.tage.map((_, i) => i)); },
    planTab(t) { planUi.tab = t; renderPlanner(); },
    planUiSet(k, v) { planUi[k] = v; renderPlanner(); },
    planSet(key, val) {
      const w = planState().wunsch;
      w[key] = ['tage', 'tagesKm', 'personen'].includes(key) ? Math.max(0, Number(val) || 0) : val;
      markChanged();
      if (['art', 'mittel', 'tempo', 'unterkunft'].includes(key)) renderPlanner();
      if (key === 'mittel' && planState().vorschlag) planRouteAll();
    },
    planAkt(a) {
      const w = planState().wunsch;
      w.aktivitaeten = (w.aktivitaeten || []).includes(a) ? w.aktivitaeten.filter(x => x !== a) : [...(w.aktivitaeten || []), a];
      markChanged(); renderPlanner();
    },
    planKey(v) {
      v = String(v || '').trim();
      if (v && !/^sk-ant-/.test(v)) return showToast('Das sieht nicht nach einem Claude-API-Schlüssel aus (beginnt mit sk-ant-).');
      if (v) session.bundle.anthropicKey = v; else delete session.bundle.anthropicKey;
      planUi.keyOpen = false; markChanged(); renderPlanner();
      showToast(v ? 'Schlüssel verschlüsselt gespeichert.' : 'Schlüssel entfernt.');
    },
    planOpen(i) { planUi.open = planUi.open === i ? null : i; renderPlanner(); drawPlanMap(false); if (planUi.open === i) planFocus(i); },
    planFit() { planUi.open = null; renderPlanner(); drawPlanMap(true); },
    // «Zurück» / «Weiter» der Detailansicht: durch die Tage blättern
    planStep(dir) {
      const v = planState().vorschlag;
      if (!v) return;
      const n = v.tage.length, cur = planUi.open == null ? (dir > 0 ? -1 : n) : planUi.open;
      planFocus((cur + dir + n) % n);
    },
    planSearch, planPick, planKml, planImport, planMapClick, planPtAdd, planAlt, planPoiSearch,
    planUiKeep(k, v) { planUi[k] = v; },
    planPoiClear() { planUi.pois = []; renderPlanner(); drawPoiLayer(); },
    planPoiOpen(k) { const p = planUi.pois[k]; if (!p) return; MapEngine.fitPts([p.coords], 14); planMenu({ name: p.name, coords: p.coords, typ: p.typ, art: p.art }); },
    planSights(on) { planUi.sights = on; if (!on) planUi.sightList = []; renderPlanner(); drawPoiLayer(); if (on) loadSights(); },
    async planCopyLinks() {
      const v = planState().vorschlag;
      if (!v) return;
      const lines = [v.titel, '', 'Ganze Reise:', ...gmTripUrls(), '', ...v.tage.map((d, i) => `Tag ${i + 1}: ${d.titel}\n${gmDayUrl(i)}`)];
      try { await navigator.clipboard.writeText(lines.join('\n')); showToast('Google-Maps-Links kopiert.'); }
      catch (e) { showToast('Kopieren nicht möglich: ' + e.message); }
    },
    planDaySet(i, k, val) { const d = planState().vorschlag.tage[i]; d[k] = val; markChanged(); },
    planStopMove(i, j, dir) {
      const z = planState().vorschlag.tage[i].zwischen, k = j + dir;
      if (k < 0 || k >= z.length) return;
      [z[j], z[k]] = [z[k], z[j]]; planChanged(i);
    },
    planStopDel(i, j) { planState().vorschlag.tage[i].zwischen.splice(j, 1); planChanged(i); },
    planDayAdd(i) {
      const v = planState().vorschlag, d = v.tage[i];
      v.tage.splice(i + 1, 0, { id: uid(), titel: 'Ruhetag', ziel: d.ziel ? { ...d.ziel } : null, zwischen: [], kiKm: 0, fahrzeit: '', highlights: [], aktivitaeten: [], uebernachtung: d.uebernachtung, notiz: '' });
      planUi.open = i + 1; planChanged(i + 1);
    },
    planDayDel(i) {
      const v = planState().vorschlag;
      if (v.tage.length < 2 || !confirm(`Tag ${i + 1} «${v.tage[i].titel}» entfernen?`)) return;
      v.tage.splice(i, 1); planUi.open = null; planChanged(Math.min(i, v.tage.length - 1));
    }
  };

  /* ---------------- Zugriffe (GoatCounter) ----------------
     Der Code der GoatCounter-Seite steht öffentlich in data/statistik.json (die Seite braucht ihn zum Zählen),
     der API-Schlüssel (nur «Read statistics») verschlüsselt im Admin-Bündel. Abfragen gehen direkt vom Browser an GoatCounter. */
  const STATS_TAGE = [7, 30, 90, 365];
  const STATS_BLUE = '#0A84FF';
  let statsUi = { tage: 30, data: null, busy: false, err: '', setup: false };
  const SIZE_DE = { phone: 'Handy', largephone: 'Grosses Handy', tablet: 'Tablet', desktop: 'Computer', desktophd: 'Computer (gross)', unknown: 'Unbekannt' };
  const regionName = (() => { try { const dn = new Intl.DisplayNames(['de-CH'], { type: 'region' }); return id => { try { return dn.of(id); } catch (e) { return id; } }; } catch (e) { return id => id; } })();
  const hourIso = t => { const d = new Date(t); d.setUTCMinutes(0, 0, 0); return d.toISOString().replace('.000Z', 'Z'); };
  async function gcGet(path, params) {
    const u = new URL(`https://${statsCode()}.goatcounter.com/api/v0/${path}`);
    Object.entries(params || {}).forEach(([k, v]) => u.searchParams.set(k, v));
    const r = await fetch(u, { headers: { Authorization: 'Bearer ' + session.bundle.goatcounterToken, 'Content-Type': 'application/json' } });
    if (r.status === 401) throw new Error('GoatCounter nimmt den API-Schlüssel nicht an (401). Unter «Einstellungen» einen neuen eintragen.');
    if (r.status === 403) throw new Error('Dem API-Schlüssel fehlt die Berechtigung «Read statistics» (403).');
    if (r.status === 429) throw new Error('Zu viele Abfragen; in einer Minute nochmals versuchen.');
    if (!r.ok) throw new Error(`GoatCounter antwortet mit Status ${r.status}.`);
    return r.json();
  }
  async function loadStats() {
    if (!statsCode() || !session.bundle.goatcounterToken || statsUi.busy) return;
    statsUi.busy = true; statsUi.err = ''; renderStats();
    const q = { start: hourIso(Date.now() - statsUi.tage * 864e5), end: hourIso(Date.now() + 3600e3) };
    try {
      // nacheinander, damit die Abfragegrenze von GoatCounter nicht greift
      const total = await gcGet('stats/total', q);
      const hits = await gcGet('stats/hits', { ...q, limit: 100 });
      const pages = {};
      for (const p of ['toprefs', 'locations', 'sizes', 'browsers', 'systems']) pages[p] = (await gcGet('stats/' + p, { ...q, limit: 8 })).stats || [];
      statsUi.data = { total, hits: hits.hits || [], pages, stand: new Date(), tage: statsUi.tage };
    } catch (e) {
      statsUi.err = /Failed to fetch|NetworkError|Load failed/.test(e.message) ? `GoatCounter nicht erreichbar. Stimmt der Code «${statsCode()}»?` : e.message;
    } finally { statsUi.busy = false; renderStats(); }
  }
  function statsBars(rows, max) {
    // waagrechte Balken: Name, Wert, Balkenlänge relativ zum grössten Wert
    return rows.map(r => `
      <div class="py-1">
        <div class="flex justify-between gap-2 text-[12px]"><span class="min-w-0 truncate">${esc(r.name)}</span><span class="tabular-nums shrink-0" style="color:var(--text-muted);">${r.count.toLocaleString('de-CH')}</span></div>
        <div class="h-1.5 mt-1 rounded-full" style="background:var(--pill-res-bg);"><div class="h-1.5 rounded-full" style="width:${max ? Math.max(2, Math.round(r.count / max * 100)) : 0}%; background:${STATS_BLUE};"></div></div>
      </div>`).join('');
  }
  function statsCard(title, inner, note = '') {
    return `<div class="p-3 rounded-xl" style="background:var(--surface-elevated); border:1px solid var(--hairline);"><div class="text-[12px] font-semibold mb-1">${title}</div>${inner}${note ? `<p class="text-[10px] mt-1.5" style="color:var(--text-muted);">${note}</p>` : ''}</div>`;
  }
  function statsColumns(points, label, fmt) {
    // senkrechte Säulen (eine Reihe, eine Farbe); Antippen oder Zeigen nennt den Wert
    const max = Math.max(1, ...points.map(p => p.v));
    const cap = `${label}-cap`;
    return `
      <div id="${cap}" class="text-[11px] h-4" style="color:var(--text-muted);">Säule antippen für den Wert · höchster Wert ${max.toLocaleString('de-CH')}</div>
      <div class="flex items-end h-28 mt-1" style="gap:2px; border-bottom:1px solid var(--hairline);" role="img" aria-label="${esc(label)}">
        ${points.map(p => `<div class="flex-1 h-full flex items-end cursor-pointer" onmouseenter="AdminApp.statsCap('${cap}', this.dataset.t)" onclick="AdminApp.statsCap('${cap}', this.dataset.t)" data-t="${esc(fmt(p))}">
          <div class="w-full" style="height:${p.v ? Math.max(3, p.v / max * 100) : 0}%; background:${STATS_BLUE}; border-radius:4px 4px 0 0;"></div></div>`).join('')}
      </div>`;
  }
  function statsHtml() {
    const code = statsCode(), tok = session.bundle.goatcounterToken;
    const small = 'px-2.5 py-1 rounded-full text-[11px] font-semibold';
    const pill = (on, label, click) => `<button type="button" onclick="${click}" class="${small} ${on ? 'bg-[#0A84FF] text-white' : ''}" style="${on ? '' : 'background:var(--pill-res-bg);'}">${label}</button>`;
    const head = `<div><h2 class="text-xl sm:text-2xl font-semibold tracking-tight">📈 Zugriffe</h2>
      <p class="text-xs mt-1" style="color:var(--text-muted);">Wer schaut die Reise an, was und wann. Gezählt mit GoatCounter: ohne Cookies, ohne gespeicherte IP-Adressen, keine einzelnen Personen erkennbar.</p></div>`;
    const setupOpen = statsUi.setup || !code || !tok;
    const setup = `
      <div class="p-3 rounded-xl space-y-2 text-[12px]" style="background:var(--surface-elevated); border:1px solid var(--hairline);">
        <div class="font-semibold">${code && tok ? 'Einstellungen' : 'Einrichten (einmalig, etwa 3 Minuten)'}</div>
        <ol class="list-decimal pl-4 space-y-1.5 text-[11px] leading-snug" style="color:var(--text-muted);">
          <li>Auf <a href="https://www.goatcounter.com/signup" target="_blank" rel="noopener noreferrer" class="text-[#0A84FF]">goatcounter.com/signup</a> ein Gratiskonto anlegen (für private, nicht kommerzielle Seiten kostenlos). Als <b>Code</b> einen kurzen Namen wählen, z. B. <i>${esc((REPO.repo || 'reise') + '-' + (REPO.owner || '').toLowerCase().slice(0, 6))}</i>; die Statistik liegt dann unter <i>code</i>.goatcounter.com.</li>
          <li>Den Code hier eintragen. Er wird in <code>data/statistik.json</code> veröffentlicht, denn die Seite braucht ihn zum Zählen.
            <div class="flex gap-2 mt-1"><input id="stats-code" value="${esc(code)}" placeholder="code" autocomplete="off" class="admin-input" style="padding:5px 9px;" /><button type="button" onclick="AdminApp.statsSetCode(document.getElementById('stats-code').value)" class="admin-btn">Speichern</button></div></li>
          <li>In GoatCounter unter <i>Settings → API</i> einen API-Schlüssel mit der Berechtigung <b>Read statistics</b> erstellen und hier einfügen. Er wird verschlüsselt im Admin-Bündel gespeichert und nur von diesem Browser an GoatCounter geschickt.
            <div class="flex gap-2 mt-1"><input id="stats-token" type="password" placeholder="${tok ? 'hinterlegt · neuen einfügen' : 'API-Schlüssel'}" autocomplete="off" class="admin-input" style="padding:5px 9px;" /><button type="button" onclick="AdminApp.statsSetToken(document.getElementById('stats-token').value)" class="admin-btn">Speichern</button></div></li>
        </ol>
        <p class="text-[10px] leading-snug" style="color:var(--text-muted);">Nicht gezählt werden: der Admin-Bereich, jeder Browser, in dem der Admin-Bereich einmal geöffnet wurde (auch eigene Handys: einmal mit <code>?admin</code> öffnen), und lokale Tests. Auf der Karte steht unten ein Hinweis auf die Zugriffsstatistik.</p>
        ${code || tok ? `<div class="flex flex-wrap gap-2">${tok ? `<button type="button" onclick="AdminApp.statsSetToken('')" class="text-[11px] text-[#ff453a]">API-Schlüssel entfernen</button>` : ''}${code ? `<button type="button" onclick="AdminApp.statsSetCode('')" class="text-[11px] text-[#ff453a]">Zählen ausschalten</button>` : ''}</div>` : ''}
      </div>`;
    if (!code || !tok) return `<div class="p-5 space-y-4">${head}${setup}</div>`;
    const d = statsUi.data;
    const bar = `
      <div class="flex flex-wrap items-center gap-1.5">
        ${STATS_TAGE.map(t => pill(statsUi.tage === t, t === 365 ? '1 Jahr' : t + ' Tage', `AdminApp.statsPeriod(${t})`)).join('')}
        <button type="button" onclick="AdminApp.statsReload()" class="${small}" style="background:var(--pill-res-bg);" ${statsUi.busy ? 'disabled' : ''}>${statsUi.busy ? '⏳' : '↻'}</button>
        <button type="button" onclick="AdminApp.statsUiSet('setup', ${!statsUi.setup})" class="${small}" style="background:var(--pill-res-bg);">⚙︎</button>
        <a href="https://${esc(code)}.goatcounter.com" target="_blank" rel="noopener noreferrer" class="${small}" style="background:var(--pill-res-bg);">GoatCounter ↗</a>
      </div>`;
    let body = '';
    if (statsUi.err) body = `<p class="text-[12px] text-[#ff453a]">${esc(statsUi.err)}</p>`;
    else if (!d) body = `<p class="text-[12px]" style="color:var(--text-muted);">${statsUi.busy ? 'Lädt …' : 'Noch nicht geladen.'}</p>`;
    else {
      const days = (d.total.stats || []).slice().sort((a, b) => a.day.localeCompare(b.day));
      const today = new Date().toISOString().slice(0, 10);
      const tDay = days.find(x => x.day === today);
      const hours = Array.from({ length: 24 }, (_, h) => ({ h, v: days.reduce((a, x) => a + ((x.hourly || [])[h] || 0), 0) }));
      const views = d.hits.filter(h => !h.event), events = d.hits.filter(h => h.event);
      const evRows = events.map(h => ({ name: h.title && h.title !== h.path ? h.title : h.path, count: h.count })).slice(0, 12);
      const total = d.total.total || 0, totalEv = d.total.total_events || 0;
      const tile = (v, l) => `<div class="p-3 rounded-xl" style="background:var(--surface-elevated); border:1px solid var(--hairline);"><div class="text-2xl font-semibold tabular-nums">${v.toLocaleString('de-CH')}</div><div class="text-[11px]" style="color:var(--text-muted);">${l}</div></div>`;
      const pg = d.pages;
      const listOf = (rows, map) => { const r = rows.map(map); return r.length ? statsBars(r, Math.max(...r.map(x => x.count))) : '<p class="text-[11px]" style="color:var(--text-muted);">keine Daten</p>'; };
      const fmtDay = iso => new Date(iso + 'T12:00:00').toLocaleDateString('de-CH', { weekday: 'short', day: 'numeric', month: 'numeric' });
      body = total === 0 && !d.hits.length ? `<p class="text-[12px]" style="color:var(--text-muted);">Noch keine Zugriffe in diesem Zeitraum. GoatCounter zählt ab der Einrichtung; eigene Besuche zählen nicht.</p>` : `
        <div class="grid grid-cols-3 gap-2">${tile(Math.max(0, total - totalEv), 'Besuche')}${tile(totalEv, 'angesehene Inhalte')}${tile(tDay ? tDay.daily : 0, 'heute')}</div>
        ${statsCard('Besucher pro Tag', statsColumns(days.map(x => ({ v: x.daily || 0, day: x.day })), 'stats-tage', p => `${fmtDay(p.day)}: ${p.v.toLocaleString('de-CH')} Besucher`) +
          `<div class="flex justify-between text-[10px] mt-1" style="color:var(--text-muted);"><span>${days[0] ? fmtDay(days[0].day) : ''}</span><span>${days.length ? fmtDay(days[days.length - 1].day) : ''}</span></div>
           <details class="mt-2"><summary class="text-[11px] cursor-pointer" style="color:var(--text-muted);">Als Tabelle</summary>
           <table class="w-full text-[11px] mt-1 tabular-nums">${days.slice().reverse().map(x => `<tr><td class="py-0.5">${fmtDay(x.day)}</td><td class="text-right">${(x.daily || 0).toLocaleString('de-CH')}</td></tr>`).join('')}</table></details>`)}
        ${statsCard('Tageszeit (Summe des Zeitraums, Zeitzone laut GoatCounter-Einstellungen)', statsColumns(hours, 'stats-stunden', p => `${String(p.h).padStart(2, '0')}–${String(p.h + 1).padStart(2, '0')} Uhr: ${p.v.toLocaleString('de-CH')}`) +
          `<div class="flex justify-between text-[10px] mt-1" style="color:var(--text-muted);"><span>0 Uhr</span><span>12 Uhr</span><span>24 Uhr</span></div>`)}
        ${statsCard('Meistgesehen', listOf(evRows, x => x), 'Etappen, Storys, Hotels, Kulinarik, Filter: jedes Öffnen eines Inhalts zählt einmal pro Besucher.')}
        ${views.length > 1 ? statsCard('Seiten', listOf(views.slice(0, 6), h => ({ name: h.path, count: h.count }))) : ''}
        ${statsCard('Woher', listOf(pg.toprefs, x => ({ name: x.name || 'Direkt (Link, App, Lesezeichen)', count: x.count })))}
        ${statsCard('Länder', listOf(pg.locations, x => ({ name: x.id && x.id.length === 2 ? regionName(x.id) : (x.name || 'Unbekannt'), count: x.count })))}
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
          ${statsCard('Geräte', listOf(pg.sizes, x => ({ name: SIZE_DE[x.id] || x.name || 'Unbekannt', count: x.count })))}
          ${statsCard('Systeme', listOf(pg.systems, x => ({ name: x.name || 'Unbekannt', count: x.count })))}
        </div>
        ${statsCard('Browser', listOf(pg.browsers, x => ({ name: x.name || 'Unbekannt', count: x.count })))}
        <p class="text-[10px]" style="color:var(--text-muted);">Stand ${d.stand.toLocaleString('de-CH', { dateStyle: 'short', timeStyle: 'short' })} · Daten: GoatCounter (${esc(code)}.goatcounter.com). Besucher sind eindeutige Besuche pro Tag und Inhalt, keine Personen.</p>`;
    }
    return `<div class="p-5 space-y-3">${head}${bar}${statsUi.setup ? setup : ''}${body}</div>`;
  }
  function statsPos() { return `${statsUi.tage === 365 ? '1 Jahr' : statsUi.tage + ' Tage'}`; }
  function openStats() {
    if (!requireSession()) return;
    if (appState.activeFilter !== 'stats') { appState.activeFilter = 'stats'; renderFilterBars(); MapEngine.applyFilter('stats'); }
    openDrawer('Zugriffe', statsHtml(), statsPos());
    drawerCtx = { type: 'stats', id: null };
    if (!statsUi.data || statsUi.data.tage !== statsUi.tage) loadStats();
  }
  function renderStats() {
    if (drawerCtx.type !== 'stats' || !document.getElementById('photo-drawer').classList.contains('open')) return;
    const sc = document.getElementById('drawer-scroll'), top = sc.scrollTop;
    sc.innerHTML = statsHtml();
    sc.scrollTop = top;
    const pos = document.getElementById('drawer-step-pos');
    if (pos) pos.textContent = statsPos();
  }
  const statsApi = {
    openStats,
    statsPeriod(t) { statsUi.tage = t; loadStats(); renderStats(); },
    statsStep(dir) { const k = STATS_TAGE.indexOf(statsUi.tage); statsApi.statsPeriod(STATS_TAGE[(k + dir + STATS_TAGE.length) % STATS_TAGE.length]); },
    statsReload() { loadStats(); },
    statsUiSet(k, v) { statsUi[k] = v; renderStats(); },
    statsCap(id, t) { const el = document.getElementById(id); if (el) el.textContent = t; },
    async statsSetCode(v) {
      const code = String(v || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\.goatcounter\.com.*$/, '');
      if (code && !/^[a-z0-9][a-z0-9-]{1,49}$/.test(code)) return showToast('Der Code besteht aus Kleinbuchstaben, Ziffern und Bindestrichen, z. B. «patagonien-mj».');
      if (!code && !confirm('Zählen ausschalten? Die Seite meldet dann keine Zugriffe mehr; die bisherigen Zahlen bleiben bei GoatCounter.')) return;
      try {
        STATISTIK = await commitJsonFile('data/statistik.json', {}, cur => ({ ...(cur && typeof cur === 'object' ? cur : {}), goatcounter: code }),
          code ? `Statistik: GoatCounter «${code}» eingeschaltet` : 'Statistik: GoatCounter ausgeschaltet');
        statsUi.data = null; statsUi.err = '';
        if (code) statsNote(); else document.querySelectorAll('.stats-note').forEach(e => e.remove());
        showToast(code ? 'Gespeichert. Die Seite zählt nach dem nächsten Veröffentlichen (etwa 1 Minute).' : 'Zählen ausgeschaltet.');
        renderStats();
        if (code) loadStats();
      } catch (e) { showToast('Speichern fehlgeschlagen: ' + e.message); }
    },
    statsSetToken(v) {
      v = String(v || '').trim();
      if (v && (v.length < 20 || /\s/.test(v))) return showToast('Das sieht nicht nach einem GoatCounter-API-Schlüssel aus.');
      if (v) session.bundle.goatcounterToken = v; else delete session.bundle.goatcounterToken;
      statsUi.data = null; statsUi.err = ''; statsUi.setup = false;
      markChanged(); renderStats();
      showToast(v ? 'API-Schlüssel verschlüsselt gespeichert.' : 'API-Schlüssel entfernt.');
      if (v) loadStats();
    }
  };

  /* ---------------- Routenführung der Etappen anpassen (data/route.json, öffentlich) ----------------
     Eine Etappe besteht aus Stützpunkten (Start, Wegpunkte, Ziel) und den Teilstrecken dazwischen.
     Tippen auf die Linie teilt eine Teilstrecke ohne Neuberechnung (neuer Wegpunkt); Tippen daneben führt die Route über
     diesen Punkt; Ziehen eines Wegpunkts berechnet nur die zwei angrenzenden Teilstrecken neu (OSRM). Der Belag (Asphalt,
     Ripio, Fähre) wird von der bisherigen Linie übernommen, wo die neue weniger als 150 m davon entfernt liegt. */
  const ROUTE_PROF = { car: '🏍️ Motorrad / Auto', bike: '🚲 Velo', foot: '🥾 Zu Fuss' };
  const ROUTE_KIND = { a: 'Asphalt', r: 'Ripio', f: 'Fähre' };
  const ROUTE_RED = '#FF2D55';
  let rUi = { idx: null, pts: [], legs: [], hist: [], dirty: false, busy: false, prof: 'car', neu: 'a' };
  const r4 = c => [Math.round(c[0] * 1e4) / 1e4, Math.round(c[1] * 1e4) / 1e4];
  function simplifyLine(cs, tol = 0.00012) {
    if (cs.length < 3) return cs.slice();
    const keep = new Uint8Array(cs.length); keep[0] = keep[cs.length - 1] = 1;
    const st = [[0, cs.length - 1]];
    while (st.length) {
      const [a, b] = st.pop(), [x1, y1] = cs[a], [x2, y2] = cs[b], dx = x2 - x1, dy = y2 - y1, L2 = dx * dx + dy * dy;
      let md = 0, mi = -1;
      for (let i = a + 1; i < b; i++) {
        const [x, y] = cs[i];
        const t = L2 ? Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / L2)) : 0;
        const ex = x1 + t * dx - x, ey = y1 + t * dy - y, d = ex * ex + ey * ey;
        if (d > md) { md = d; mi = i; }
      }
      if (mi >= 0 && md > tol * tol) { keep[mi] = 1; st.push([a, mi], [mi, b]); }
    }
    return cs.filter((_, i) => keep[i]);
  }
  const joinLegs = legs => legs.reduce((a, l, k) => a.concat(k ? l.slice(1) : l), []);
  const lineKm = cs => cs.slice(1).reduce((a, c, k) => a + distM(cs[k], c), 0) / 1000;
  function routeStages() { return STAGES.map((s, i) => ({ s, i })).filter(({ s, i }) => i > 0 && (ROUTE_GEOMETRY[s.id] || s.km > 0)); }
  function routeLoad(i) {
    const s = STAGES[i], runs = ROUTE_GEOMETRY[s.id];
    rUi.idx = i; rUi.hist = []; rUi.dirty = false;
    if (runs && runs.length) {
      const line = joinLegs(runs.map(r => r[1]));
      const e = ROUTE_EDITS[s.id];
      const pts = e && Array.isArray(e.pts) && e.pts.length >= 2 ? e.pts : [line[0], line[line.length - 1]];
      // Linie an den Stützpunkten in Teilstrecken teilen
      const cut = [0];
      pts.slice(1, -1).forEach(p => {
        let best = cut[cut.length - 1], bd = Infinity;
        for (let k = cut[cut.length - 1]; k < line.length; k++) { const d = distM(line[k], p); if (d < bd) { bd = d; best = k; } }
        cut.push(Math.max(best, cut[cut.length - 1]));
      });
      cut.push(line.length - 1);
      rUi.pts = pts.map(r4);
      rUi.legs = cut.slice(1).map((c, k) => line.slice(cut[k], c + 1));
      rUi.legs.forEach((l, k) => { if (l.length < 2) rUi.legs[k] = [rUi.pts[k], rUi.pts[k + 1]]; });
    } else {
      // Etappe ohne Linie: vom vorherigen Etappenort zum Etappenort
      const a = STAGES[i - 1].coords, b = s.coords;
      rUi.pts = [r4(a), r4(b)]; rUi.legs = [[r4(a), r4(b)]];
      routeLeg(0).then(() => { rUi.dirty = true; routeDraw(); renderRoute(); });
    }
    routeDraw(true); renderRoute();
  }
  async function osrm(a, b) {
    const url = `https://routing.openstreetmap.de/routed-${rUi.prof}/route/v1/driving/${a.join(',')};${b.join(',')}?overview=full&geometries=geojson`;
    const j = await (await fetch(url)).json();
    if (j.code !== 'Ok' || !j.routes || !j.routes[0]) throw new Error(j.message || j.code || 'keine Route');
    const cs = simplifyLine(j.routes[0].geometry.coordinates).map(r4);
    cs[0] = a; cs[cs.length - 1] = b;   // Teilstrecken schliessen genau an den Stützpunkten an
    return cs;
  }
  async function routeLeg(k) {
    try { rUi.legs[k] = await osrm(rUi.pts[k], rUi.pts[k + 1]); }
    catch (e) { rUi.legs[k] = [rUi.pts[k], rUi.pts[k + 1]]; showToast('Keine Route gefunden, Teilstrecke als Gerade: ' + e.message); }
  }
  function routeSnap() { rUi.hist.push(JSON.stringify({ pts: rUi.pts, legs: rUi.legs })); if (rUi.hist.length > 30) rUi.hist.shift(); }
  async function routeRecalc(ks) {
    rUi.busy = true; renderRoute();
    for (const k of ks) if (k >= 0 && k < rUi.legs.length) await routeLeg(k);
    rUi.busy = false; rUi.dirty = true; routeDraw(); renderRoute();
  }
  function routeDraw(fit) {
    if (rUi.idx == null) return;
    const s = STAGES[rUi.idx], feats = [];
    const orig = ROUTE_ORIG[s.id];
    if (orig) feats.push({ type: 'Feature', properties: { alt: true, c: '#8e8e93' }, geometry: { type: 'LineString', coordinates: joinLegs(orig.map(r => r[1])) } });
    rUi.legs.forEach((l, k) => feats.push({ type: 'Feature', properties: { c: ROUTE_RED, routed: l.length > 2, hl: true, day: k, leg: k }, geometry: { type: 'LineString', coordinates: l } }));
    const n = rUi.pts.length;
    const items = rUi.pts.map((p, k) => k === 0 || k === n - 1
      ? { id: 'rp-' + k, coords: p, icon: k ? 'B' : 'A', cls: 'pin-plan', bg: ROUTE_RED, badge: k ? 'Ziel' : 'Start', title: k ? s.title : (STAGES[rUi.idx - 1] || {}).title || 'Start', sub: s.label, onclick: () => {} }
      : { id: 'rp-' + k, coords: p, icon: '◦', cls: 'pin-plan-via', badge: `Wegpunkt ${k}`, title: 'Ziehen verschiebt die Strecke', sub: 'Antippen zum Entfernen', onclick: () => routePtMenu(k),
          draggable: true, ondragend: c => routeMove(k, r4(c)) });
    MapEngine.drawPlan({ type: 'FeatureCollection', features: feats }, items);
    if (fit) { const all = joinLegs(rUi.legs); if (all.length) MapEngine.fitPts(all, 12); }
  }
  // Klick auf die Karte im Filter «Route»
  function routeMapClick(c, hit) {
    if (rUi.idx == null) return showToast('Zuerst eine Etappe wählen.');
    if (rUi.busy) return;
    c = r4(c);
    if (hit && !hit.alt && hit.leg != null) {
      // auf der Linie: Teilstrecke an der nächsten Stelle teilen, ohne neu zu rechnen
      const k = +hit.leg, l = rUi.legs[k];
      let bi = 1, bd = Infinity;
      for (let j = 1; j < l.length - 1; j++) { const d = distM(l[j], c); if (d < bd) { bd = d; bi = j; } }
      if (l.length < 3) { routeSnap(); rUi.pts.splice(k + 1, 0, c); rUi.legs.splice(k, 1, [l[0], c], [c, l[1]]); }
      else { routeSnap(); const p = l[bi]; rUi.pts.splice(k + 1, 0, p); rUi.legs.splice(k, 1, l.slice(0, bi + 1), l.slice(bi)); }
      rUi.dirty = true; routeDraw(); renderRoute();
      return showToast('Wegpunkt gesetzt. Ziehen, um die Strecke zu verlegen.');
    }
    // daneben: Route über diesen Punkt führen (Teilstrecke mit dem kleinsten Abstand)
    let bk = 0, bd = Infinity;
    rUi.legs.forEach((l, k) => l.forEach(p => { const d = distM(p, c); if (d < bd) { bd = d; bk = k; } }));
    routeSnap();
    rUi.pts.splice(bk + 1, 0, c);
    rUi.legs.splice(bk, 1, [rUi.pts[bk], c], [c, rUi.pts[bk + 2]]);
    routeRecalc([bk, bk + 1]);
  }
  function routeMove(k, c) { routeSnap(); rUi.pts[k] = c; routeRecalc([k - 1, k]); }
  function routePtDel(k) {
    MapEngine.closePopup();
    if (k <= 0 || k >= rUi.pts.length - 1) return;
    routeSnap();
    rUi.pts.splice(k, 1);
    rUi.legs.splice(k - 1, 2, [rUi.pts[k - 1], rUi.pts[k]]);
    routeRecalc([k - 1]);
  }
  function routePtMenu(k) {
    MapEngine.popup(rUi.pts[k], `<div style="font-size:12px;"><div style="font-weight:700;">Wegpunkt ${k}</div>
      <button type="button" onclick="AdminApp.routePtDel(${k})" style="display:block; width:100%; text-align:left; padding:6px 10px; margin-top:6px; border-radius:9px; font-weight:600; color:#ff453a; background:var(--pill-res-bg, #2c2c2e);">✕ Entfernen (Strecke neu berechnen)</button></div>`);
  }
  // Belag der neuen Linie: von der bisherigen Linie übernehmen, sonst die gewählte Vorgabe
  // Abstand in Metern von Punkt c zur Strecke a–b (lokal eben gerechnet)
  function segDistM(c, a, b) {
    const kx = 111320 * Math.cos(c[1] * Math.PI / 180), ky = 110540;
    const ax = (a[0] - c[0]) * kx, ay = (a[1] - c[1]) * ky, bx = (b[0] - c[0]) * kx, by = (b[1] - c[1]) * ky;
    const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
    const t = L2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L2)) : 0;
    return Math.hypot(ax + t * dx, ay + t * dy);
  }
  function routeRuns(id) {
    // Bezugsstrecken mit Belag: aktuelle Linie, dann die ursprüngliche
    const ref = [];
    [ROUTE_GEOMETRY[id], ROUTE_ORIG[id]].forEach(runs => (runs || []).forEach(([k, cs]) => {
      for (let j = 1; j < cs.length; j++) {
        const a = cs[j - 1], b = cs[j];
        ref.push({ a, b, k, w: Math.min(a[0], b[0]) - 0.002, e: Math.max(a[0], b[0]) + 0.002, s: Math.min(a[1], b[1]) - 0.002, n: Math.max(a[1], b[1]) + 0.002 });
      }
    }));
    const line = joinLegs(rUi.legs);
    const kinds = line.map(c => {
      let bk = rUi.neu, bd = 150;
      for (const r of ref) {
        if (c[0] < r.w || c[0] > r.e || c[1] < r.s || c[1] > r.n) continue;
        const d = segDistM(c, r.a, r.b);
        if (d < bd) { bd = d; bk = r.k; }
      }
      return bk;
    });
    // das Stück von Punkt j-1 nach j bekommt den Belag von Punkt j; Abschnitte teilen sich den Wechselpunkt wie in trip.js
    const runs = [];
    line.forEach((c, j) => {
      const last = runs[runs.length - 1];
      if (!last) runs.push([kinds[j], [c]]);
      else if (last[0] === kinds[j]) last[1].push(c);
      else runs.push([kinds[j], [last[1][last[1].length - 1], c]]);
    });
    return runs.filter(r => r[1].length > 1);
  }
  // km und Ripio: Angabe aus trip.js plus die Differenz zwischen neuer und ursprünglicher Linie
  // (die gespeicherte Linie ist vereinfacht und misst etwas weniger als die angegebenen km)
  function routeStats(runs, id) {
    const len = rs => rs.reduce((a, r) => a + lineKm(r[1]), 0), rip = rs => len(rs.filter(r => r[0] === 'r'));
    const o = STAGE_ORIG[id] || {}, orig = ROUTE_ORIG[id];
    let km = len(runs), ripKm = rip(runs);
    if (orig && typeof o.km === 'number') km = o.km + km - len(orig);
    if (orig && typeof o.ripioKm === 'number') ripKm = o.ripioKm + ripKm - rip(orig);
    km = Math.max(0, Math.round(km)); ripKm = Math.max(0, Math.min(km, Math.round(ripKm)));
    return { km, ripioKm: ripKm, ripioPct: km ? Math.round(ripKm / km * 100) : 0 };
  }
  async function routeSave() {
    const s = STAGES[rUi.idx];
    if (!s || rUi.busy) return;
    const runs = routeRuns(s.id), st = routeStats(runs, s.id);
    const entry = { pts: rUi.pts, runs, ...st, stand: new Date().toISOString().slice(0, 10) };
    rUi.busy = true; renderRoute();
    try {
      ROUTE_EDITS = await commitJsonFile('data/route.json', {}, cur => ({ ...(cur && typeof cur === 'object' ? cur : {}), [s.id]: entry }),
        `Route ${s.label}: Linienführung angepasst (${st.km} km, ${st.ripioPct} % Ripio)`);
      applyRouteEdits();
      rUi.dirty = false; rUi.hist = [];
      showToast(`Gespeichert: ${s.label} ${st.km} km. Öffentlich nach dem nächsten Veröffentlichen (etwa 1 Minute).`);
    } catch (e) { showToast('Speichern fehlgeschlagen: ' + e.message); }
    finally { rUi.busy = false; routeLoad(rUi.idx); }
  }
  async function routeReset() {
    const s = STAGES[rUi.idx];
    if (!s || !ROUTE_EDITS[s.id] || !confirm(`Für ${s.label} wieder die ursprüngliche Linie aus trip.js verwenden?`)) return;
    rUi.busy = true; renderRoute();
    try {
      ROUTE_EDITS = await commitJsonFile('data/route.json', {}, cur => { const n = { ...(cur || {}) }; delete n[s.id]; return n; }, `Route ${s.label}: ursprüngliche Linie wiederhergestellt`);
      applyRouteEdits();
      showToast(`${s.label}: ursprüngliche Linie wiederhergestellt.`);
    } catch (e) { showToast('Zurücksetzen fehlgeschlagen: ' + e.message); }
    finally { rUi.busy = false; routeLoad(rUi.idx); }
  }
  function routeHtml() {
    const small = 'px-2.5 py-1 rounded-full text-[11px] font-semibold';
    const pill = (on, label, click) => `<button type="button" onclick="${click}" class="${small} ${on ? 'bg-[#0A84FF] text-white' : ''}" style="${on ? '' : 'background:var(--pill-res-bg);'}">${label}</button>`;
    const list = routeStages();
    const s = rUi.idx != null ? STAGES[rUi.idx] : null;
    let cur = '';
    if (s) {
      const runs = routeRuns(s.id), st = routeStats(runs, s.id), o = STAGE_ORIG[s.id] || s, e = ROUTE_EDITS[s.id];
      const vias = rUi.pts.slice(1, -1);
      cur = `
        <div class="p-3 rounded-xl space-y-2 text-[12px]" style="background:var(--surface-elevated); border:1px solid ${rUi.dirty ? '#FF9F0A' : 'var(--hairline)'};">
          <div class="flex items-baseline justify-between gap-2"><span class="font-semibold">${esc(s.label)} · ${esc(s.title)}</span>${e ? '<span class="text-[10px] px-2 py-0.5 rounded-full" style="background:var(--pill-res-bg);">angepasst</span>' : ''}</div>
          <div class="grid grid-cols-3 gap-2 text-center">
            <div><div class="text-lg font-semibold tabular-nums">${st.km}</div><div class="text-[10px]" style="color:var(--text-muted);">km neu</div></div>
            <div><div class="text-lg font-semibold tabular-nums" style="color:var(--text-muted);">${o.km ?? '–'}</div><div class="text-[10px]" style="color:var(--text-muted);">km ursprünglich</div></div>
            <div><div class="text-lg font-semibold tabular-nums">${st.ripioPct} %</div><div class="text-[10px]" style="color:var(--text-muted);">Ripio (${st.ripioKm} km)</div></div>
          </div>
          ${rUi.busy ? '<p class="text-[11px] text-[#FF9F0A]">Berechnet …</p>' : rUi.dirty ? '<p class="text-[11px] text-[#FF9F0A]">Nicht gespeichert.</p>' : ''}
          <div class="text-[11px] font-semibold" style="color:var(--text-muted);">Wegpunkte</div>
          ${vias.length ? vias.map((p, j) => `<div class="flex items-center gap-2"><span class="w-5 text-center">◦</span><span class="flex-1 tabular-nums text-[11px]" style="color:var(--text-muted);">${j + 1}: ${p[1].toFixed(4)}, ${p[0].toFixed(4)}</span><button type="button" onclick="AdminApp.routePtDel(${j + 1})" class="${small} text-[#ff453a]" style="background:var(--pill-res-bg);" aria-label="Wegpunkt entfernen" ${rUi.busy ? 'disabled' : ''}>✕</button></div>`).join('') : '<p class="text-[11px]" style="color:var(--text-muted);">keine. Auf die rote Linie tippen setzt einen.</p>'}
          <div class="flex flex-wrap gap-1.5 pt-1">
            <button type="button" onclick="AdminApp.routeSave()" class="admin-btn" ${rUi.busy || !rUi.dirty ? 'disabled' : ''}>Speichern und veröffentlichen</button>
            <button type="button" onclick="AdminApp.routeUndo()" class="${small}" style="background:var(--pill-res-bg);" ${rUi.hist.length && !rUi.busy ? '' : 'disabled'}>↶ Rückgängig</button>
            <button type="button" onclick="AdminApp.routeDiscard()" class="${small}" style="background:var(--pill-res-bg);" ${rUi.dirty && !rUi.busy ? '' : 'disabled'}>Verwerfen</button>
            ${e ? `<button type="button" onclick="AdminApp.routeReset()" class="${small} text-[#ff453a]" style="background:var(--pill-res-bg);" ${rUi.busy ? 'disabled' : ''}>Ursprüngliche Linie</button>` : ''}
          </div>
        </div>
        <div class="space-y-2">
          <div><span class="text-[11px]" style="color:var(--text-muted);">Berechnen für</span><div class="flex flex-wrap gap-1.5 mt-1">${Object.entries(ROUTE_PROF).map(([k, l]) => pill(rUi.prof === k, l, `AdminApp.routeSet('prof','${k}')`)).join('')}</div></div>
          <div><span class="text-[11px]" style="color:var(--text-muted);">Belag neuer Abschnitte</span><div class="flex flex-wrap gap-1.5 mt-1">${['a', 'r'].map(k => pill(rUi.neu === k, ROUTE_KIND[k], `AdminApp.routeSet('neu','${k}')`)).join('')}</div></div>
        </div>`;
    }
    return `<div class="p-5 space-y-3">
      <div><h2 class="text-xl sm:text-2xl font-semibold tracking-tight">✏️ Routenführung</h2>
        <p class="text-xs mt-1" style="color:var(--text-muted);">Die veröffentlichte Linie einer Etappe anpassen. Auf die rote Linie tippen setzt einen Wegpunkt; ihn ziehen verlegt die Strecke. Tippen neben die Linie führt die Route über diesen Punkt. Grau: die ursprüngliche Linie.</p></div>
      <select onchange="AdminApp.routePick(+this.value)" class="admin-input">
        <option value="-1" ${s ? '' : 'selected'}>Etappe wählen …</option>
        ${list.map(({ s: x, i }) => `<option value="${i}" ${rUi.idx === i ? 'selected' : ''}>${esc(x.label)} · ${esc(x.title)} · ${x.km} km${ROUTE_EDITS[x.id] ? ' · angepasst' : ''}${ROUTE_GEOMETRY[x.id] ? '' : ' · ohne Linie'}</option>`).join('')}
      </select>
      ${cur}
      <p class="text-[10px] leading-snug" style="color:var(--text-muted);">Routen: OSRM auf OpenStreetMap-Daten (© OpenStreetMap-Mitwirkende, ODbL). Der Belag wird von der bisherigen Linie übernommen, wo die neue höchstens 150 m daneben liegt; sonst gilt die Vorgabe oben. Gespeichert wird in data/route.json; km, Ripio-Anteil und Gesamt-km der folgenden Etappen passen sich an.</p>
    </div>`;
  }
  function routePos() { return rUi.idx != null ? STAGES[rUi.idx].label : 'Etappe wählen'; }
  function renderRoute() {
    if (drawerCtx.type !== 'route' || !document.getElementById('photo-drawer').classList.contains('open')) return;
    const sc = document.getElementById('drawer-scroll'), top = sc.scrollTop;
    sc.innerHTML = routeHtml();
    sc.scrollTop = top;
    const pos = document.getElementById('drawer-step-pos');
    if (pos) pos.textContent = routePos();
  }
  function openRouteEditor() {
    if (!requireSession()) return;
    if (appState.activeFilter !== 'route') { appState.activeFilter = 'route'; renderFilterBars(); MapEngine.applyFilter('route'); }
    openDrawer('Route', routeHtml(), routePos());
    drawerCtx = { type: 'route', id: null };
    if (rUi.idx != null) routeDraw(true); else MapEngine.drawPlan({ type: 'FeatureCollection', features: [] }, []);
  }
  const routeApi = {
    openRouteEditor, routeMapClick, routePtDel, routeSave, routeReset,
    routePick(i) {
      if (rUi.dirty && !confirm('Die Änderungen an dieser Etappe sind nicht gespeichert. Verwerfen?')) return renderRoute();
      if (i < 0) { rUi.idx = null; MapEngine.drawPlan({ type: 'FeatureCollection', features: [] }, []); return renderRoute(); }
      routeLoad(i);
    },
    routeStep(dir) {
      const list = routeStages().map(x => x.i);
      if (!list.length) return;
      const n = list.length, k = list.indexOf(rUi.idx);
      routeApi.routePick(list[k < 0 ? (dir > 0 ? 0 : n - 1) : (k + dir + n) % n]);
    },
    routeUndo() { const h = rUi.hist.pop(); if (!h) return; Object.assign(rUi, JSON.parse(h)); rUi.dirty = true; routeDraw(); renderRoute(); },
    routeDiscard() { if (rUi.idx != null) routeLoad(rUi.idx); },
    routeSet(k, v) { rUi[k] = v; renderRoute(); }
  };

  window.AdminApp = {
    ...planApi, ...statsApi, ...routeApi,
    openCosts, closeCosts, saveCosts, exportCsv, publishPhotos, openSettings, changePassword, replaceToken, logout,
    requestDelete, submitDelete, withdrawDelete, rejectDelete, approveDelete, openDeleteRequests,
    editLokal, findLokal, saveLokal, deleteLokal,
    exportJson, fetchRates, newCost, costBadge, editAnreise, saveAnreise, deleteAnreise,
    anbieterOptions: art => '<option value="">— später wählen</option>' + anbieterFor(art).map(([k, a]) => `<option value="${k}">${esc(a.name)}</option>`).join(''), stageCostsHtml, editHotel, saveHotel, saveHotelCriteria, hotelFromOsm, hotelUpload,
settle(i) {
      const z = settlements(balances().bal)[i];
      if (!z) return;
      session.bundle.kosten.push({ id: uid(), typ: 'ausgleich', datum: todayIso(), etappe: '', kategorie: 'Ausgleich',
        beschreibung: `Zahlung ${z.von} an ${z.an}`, betrag: Math.round(z.chf * 100) / 100, waehrung: baseCur(), bezahltVon: z.von, an: z.an });
      markChanged(); renderCosts();
    },
    sp(patch) { go(patch || {}); },
    setForm(key, val, silent) {
      if (!form) return;
      form[key] = val;
      if (key === 'lokal' && val) {
        const l = LOKALE.find(x => x.id === val);
        if (l) { form.etappe = l.stage || form.etappe; form.kategorie = catForArt(l.art); if (!form.beschreibung) form.beschreibung = l.name; if (!form.ort) form.ort = l.ort || ''; }
      }
      if (key === 'modus' && val === 'betraege') form.personen.forEach(p => { if (form.werte[p] == null || form.modus !== 'betraege') form.werte[p] = ''; });
      if (key === 'modus' && val === 'anteile') form.personen.forEach(p => { if (!(Number(form.werte[p]) >= 1)) form.werte[p] = 1; });
      if (key === 'beschreibung' && !form.id && !form.kategorieSet) form.kategorie = guessCategory(val);
      if (key === 'kategorie') form.kategorieSet = true;
      if (!silent) renderCosts();
    },
    togglePerson(p) {
      const on = form.personen.includes(p);
      form.personen = on ? form.personen.filter(x => x !== p) : members().filter(x => x === p || form.personen.includes(x));
      renderCosts();
    },
    stepShare(p, d) { form.werte[p] = Math.max(1, (Number(form.werte[p]) || 1) + d); renderCosts(); },
    setShare(p, v) { form.werte[p] = v.replace(',', '.'); renderCosts(); },
    saveForm, newPayment, importSplid, importCsv, csvApply,
    csvSet(k, v) { csvOpt[k] = v; renderCosts(); },
    csvRow(n, k, v) { const r = csvRows.find(x => x.n === n); if (r) r[k] = v; renderCosts(); },
    savePerson() {
      const name = $('sp-person').value.trim();
      if (!name || name === 'Gemeinsam') return showToast('Bitte einen Namen eingeben.');
      const b = session.bundle, old = ui.id;
      const mem = members();
      if (name !== old && mem.includes(name)) return showToast('Diesen Namen gibt es schon.');
      if (old) {
        b.personen = mem.map(p => (p === old ? name : p));
        b.kosten.forEach(k => {
          if (k.bezahltVon === old) k.bezahltVon = name;
          if (k.an === old) k.an = name;
          if (k.teilen) {
            k.teilen.personen = (k.teilen.personen || []).map(p => (p === old ? name : p));
            if (k.teilen.werte && old in k.teilen.werte) { k.teilen.werte[name] = k.teilen.werte[old]; delete k.teilen.werte[old]; }
          }
        });
      } else {
        // Neue Person: bisherige Ausgaben «für alle» bleiben bei den bisherigen Personen
        b.kosten.forEach(k => { if (!k.teilen && !isTransfer(k)) k.teilen = { modus: 'gleich', personen: [...mem] }; });
        b.personen = [...mem, name];
      }
      markChanged();
      go({ view: null, id: null, more: true });
    },
    removePerson() {
      const b = session.bundle;
      b.personen = members().filter(p => p !== ui.id);
      markChanged();
      go({ view: null, id: null });
    },
    hereCoords() {
      if (!navigator.geolocation) return showToast('Standort wird nicht unterstützt.');
      navigator.geolocation.getCurrentPosition(p => {
        form.coordsText = `${p.coords.latitude.toFixed(5)}, ${p.coords.longitude.toFixed(5)}`;
        renderCosts();
      }, e => showToast('Standort nicht verfügbar: ' + e.message), { enableHighAccuracy: true, timeout: 10000 });
    },
    showCostOnMap(id) {
      const k = session.bundle.kosten.find(x => x.id === id), c = k && costCoords(k);
      if (!c) return;
      closeCosts();
      selectFilter('costs');
      MapEngine.flyTo(c.coords, 15, true);
    },
    // Eingabe in der Abrechnungswährung; gespeichert wird weiter CHF pro Einheit
    setRate(c, v) {
      const x = Number(String(v).replace(',', '.')) || 0, b = baseCur();
      if (c === 'CHF') { if (x > 0) session.bundle.kurse[b] = 1 / x; }
      else session.bundle.kurse[c] = b === 'CHF' ? x : x * chfPer(b);
      markChanged(); renderCosts();
    },
    async setBase(c) {
      if (!(await ensureRate(c))) return renderCosts();
      session.bundle.abrechnung = c;
      markChanged(); renderCosts();
      showToast(`Abrechnung in ${c} (${curName(c)}).`);
    },
    async setCurrency(c) {
      if (!form) return;
      form.waehrung = c; form.kursEdited = false; form.kursFest = false;
      form.kursBase = c === baseCur() ? '' : fmtRate(rateOf({ waehrung: c }));
      renderCosts();
      if (c !== baseCur() && !(chfPer(c) > 0)) {
        await ensureRate(c);
        if (form && form.waehrung === c) { form.kursBase = fmtRate(rateOf({ waehrung: c })); renderCosts(); }
      }
    },
    setKurs(v) {
      if (!form) return;
      form.kursBase = v.replace(',', '.'); form.kursEdited = true;
      const el = $('sp-kurs-info'); if (el) el.innerHTML = kursInfo(form);
    },
    // aus der Karte oder dem Tag: Detail; aus dem Detail: bearbeiten
    editCost(id, fromOutside) {
      const k = session.bundle.kosten.find(x => x.id === id);
      if (!k) return;
      if (fromOutside) { ui.view = 'detail'; ui.id = id; openCosts(); return; }
      form = formFrom(k);
      form.kategorieSet = true;
      go({ view: 'edit', picker: null, formMore: true });
    },
    cancelEdit() { const id = form && form.id; form = null; go({ view: id ? 'detail' : null, id, picker: null }); },
    deleteCost(id) {
      const k = session.bundle.kosten.find(x => x.id === id);
      if (!k || !confirm(`«${k.beschreibung || k.kategorie}» löschen?`)) return;
      session.bundle.kosten = session.bundle.kosten.filter(x => x.id !== id);
      form = null;
      markChanged();
      go({ view: null, picker: null });
    }
  };

  window.addEventListener('beforeunload', ev => { if (costsDirty) { ev.preventDefault(); ev.returnValue = ''; } });

  injectUi();
  if (!window.isSecureContext || !crypto.subtle) {
    $('admin-gate-body').textContent = 'Der Admin-Bereich braucht eine sichere Verbindung (https).';
    return;
  }
  loadEncFile()
    .then(file => (file ? showLogin(file) : showSetup()))
    .catch(e => { $('admin-gate-body').textContent = e.message; });
})();
