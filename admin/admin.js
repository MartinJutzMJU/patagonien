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

      <div id="modal-costs" class="fixed inset-0 z-[75] hidden bg-black/85 p-0 sm:p-4 flex items-center justify-center">
        <div class="w-full h-full max-w-6xl apple-surface sm:rounded-2xl flex flex-col overflow-hidden" style="background:var(--surface-solid);">
          <div class="px-4 sm:px-6 py-4 flex flex-wrap items-center justify-between gap-3 shrink-0" style="border-bottom:1px solid var(--hairline);">
            <div>
              <h2 class="text-lg sm:text-2xl font-semibold tracking-tight">💰 Kosten der Reise</h2>
              <p class="text-xs mt-0.5" style="color:var(--text-muted);">Nur im Admin-Bereich sichtbar · verschlüsselt im Repo gespeichert</p>
            </div>
            <div class="flex flex-wrap items-center gap-2">
              <span id="costs-dirty" class="hidden text-[11px] text-[#ff9f0a]">● nicht gespeichert</span>
              <button onclick="AdminApp.exportCsv()" class="px-3.5 py-2 rounded-full text-xs font-medium" style="background:var(--pill-res-bg);">↓ CSV</button>
              <button onclick="AdminApp.exportJson()" class="px-3.5 py-2 rounded-full text-xs font-medium" style="background:var(--pill-res-bg);">↓ JSON</button>
              <button onclick="AdminApp.saveCosts()" id="btn-costs-save" class="px-3.5 py-2 rounded-full text-xs font-semibold bg-[#30D158] text-black">🔒 Speichern</button>
              <button onclick="AdminApp.closeCosts()" class="w-8 h-8 rounded-full flex items-center justify-center text-sm" style="background:var(--pill-res-bg);">✕</button>
            </div>
          </div>
          <div class="flex-1 overflow-y-auto p-4 sm:p-6 space-y-6" id="costs-body"></div>
        </div>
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
      .cost-bar { height:8px; border-radius:9999px; background:#30d158; }`;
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
  function toChf(k) {
    const rate = Number(session.bundle.kurse[k.waehrung] ?? 0);
    return Number(k.betrag || 0) * rate;
  }
  function isTransfer(k) { return k.typ === 'ausgleich'; }
  // Anteile einer Ausgabe in CHF je Person
  function sharesOf(k) {
    const tot = toChf(k);
    if (isTransfer(k)) return { [k.an]: tot };
    const t = k.teilen || {};
    const ps = Array.isArray(t.personen) && t.personen.length ? t.personen : members();
    const out = {};
    if (t.modus === 'betraege') {
      const rate = Number(session.bundle.kurse[k.waehrung] ?? 0);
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
      const tot = toChf(k);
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
    Object.entries(bal).forEach(([p, v]) => { const c = Math.round(v * 100); if (c > 0) cr.push([p, c]); else if (c < 0) db.push([p, -c]); });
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
        onclick: () => { editId = k.id; draft = null; openCosts(true); }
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
    const tot = list.reduce((a, k) => a + toChf(k), 0);
    return `<button onclick="AdminApp.openCosts()" class="w-full text-left text-[11px] px-3 py-2 rounded-xl" style="background:rgba(48,209,88,.12); color:#30D158;">💰 ${list.length} ${list.length === 1 ? 'Ausgabe' : 'Ausgaben'} · ${chf(tot)} · ${esc([...new Set(list.map(k => k.bezahltVon))].join(', '))} bezahlt</button>`;
  }
  function stageCostsHtml(s) {
    if (!session) return '';
    const list = costsMatching({ etappe: s.id });
    const tot = list.reduce((a, k) => a + toChf(k), 0);
    const anreise = /Anreise|Rückreise/.test(s.kmLabel || '') ? CATEGORIES.find(c => /Anreise/.test(c)) : null;
    const pre = JSON.stringify({ etappe: s.id, ...(anreise ? { kategorie: anreise } : {}) }).replace(/"/g, '&quot;');
    return `
      <div class="space-y-2 pt-3" style="border-top:1px solid var(--hairline);">
        <div class="flex items-center justify-between gap-2">
          <div class="text-xs font-semibold">💰 Kosten des Tages${list.length ? ` · ${chf(tot)}` : ''}</div>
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

  function setDirty(v) {
    costsDirty = v;
    const d = $('costs-dirty');
    if (d) d.classList.toggle('hidden', !v);
  }

  function renderCosts() {
    const b = session.bundle;
    const list = [...b.kosten].sort((x, y) => String(x.datum).localeCompare(String(y.datum)));
    const ausg = list.filter(k => !isTransfer(k));
    const total = ausg.reduce((s, k) => s + toChf(k), 0);
    const byCat = {};
    ausg.forEach(k => { byCat[k.kategorie] = (byCat[k.kategorie] || 0) + toChf(k); });
    const { bal, paid, owed } = balances();
    Object.keys(bal).forEach(p => { if (Math.abs(bal[p]) < 0.005) bal[p] = 0; });
    const plan = settlements(bal);
    const mem = members();
    const catMax = Math.max(1, ...Object.values(byCat));
    const tile = (label, val, sub = '') => `
      <div class="rounded-2xl p-4" style="background:var(--surface-elevated);">
        <div class="text-[11px] uppercase tracking-wide" style="color:var(--text-muted);">${label}</div>
        <div class="text-xl font-semibold mt-1" style="font-variant-numeric:tabular-nums;">${val}</div>
        ${sub ? `<div class="text-[11px] mt-0.5" style="color:var(--text-muted);">${sub}</div>` : ''}
      </div>`;
    const opt = (arr, sel) => arr.map(v => `<option value="${esc(v)}" ${v === sel ? 'selected' : ''}>${esc(v)}</option>`).join('');
    const ed = editId ? b.kosten.find(k => k.id === editId) : null;
    const d0 = ed || draft || {};
    const curs = Object.keys(b.kurse);
    const t = d0.teilen || {};
    const tp = Array.isArray(t.personen) && t.personen.length ? t.personen : mem;
    const modus = t.modus || 'gleich';
    const lokOpts = LOKALE.map(l => `<option value="${esc(l.id)}" ${d0.lokal === l.id ? 'selected' : ''}>${esc((STAGES.find(s => s.id === l.stage) || {}).day || '')} · ${esc((LOKAL_ARTEN[l.art] || {}).label || '')} · ${esc(l.name)}</option>`).join('');
    const stays = typeof hotelStays === 'function' ? hotelStays() : [];
    const hotOpts = stays.map(s => `<option value="${s.id}" ${d0.hotel === s.id ? 'selected' : ''}>${esc(s.label)} · ${esc(s.info.name || s.ort)}</option>`).join('');

    $('costs-body').innerHTML = `
      <div class="grid grid-cols-2 md:grid-cols-4 gap-3">
        ${tile('Total', chf(total), `${ausg.length} Ausgaben`)}
        ${tile('Pro Person', chf(total / Math.max(1, mem.length)), `${mem.length} ${mem.length === 1 ? 'Person' : 'Personen'}`)}
        ${tile('Pro km', chf(total / TOTAL_KM), `${TOTAL_KM.toLocaleString('de-CH')} km`)}
        ${tile('Pro Tag', chf(total / TOTAL_DAYS), `${TOTAL_DAYS} Tage`)}
      </div>

      <div class="grid md:grid-cols-2 gap-6">
        <div>
          <h3 class="text-sm font-semibold mb-2">⚖️ Ausgleich</h3>
          <div class="text-[11px] mb-2" style="color:var(--text-muted);">Bezahlt minus Anteil. Positiv: bekommt Geld zurück.</div>
          ${mem.map(p => `
            <div class="flex items-center justify-between py-1.5 text-xs gap-2" style="border-bottom:1px solid var(--hairline);">
              <span class="font-medium">${esc(p)}</span>
              <span style="color:var(--text-muted); font-variant-numeric:tabular-nums;">bezahlt ${chf(paid[p] || 0)} · Anteil ${chf(owed[p] || 0)}</span>
              <span class="font-semibold" style="font-variant-numeric:tabular-nums; color:${(bal[p] || 0) >= 0.005 ? '#30D158' : (bal[p] || 0) <= -0.005 ? '#ff453a' : 'var(--text)'};">${(bal[p] || 0) >= 0 ? '+' : ''}${chf(bal[p] || 0)}</span>
            </div>`).join('')}
          <div class="mt-3 space-y-1.5">
            ${plan.length ? plan.map((z, i) => `
              <div class="flex items-center justify-between gap-2 text-xs p-2 rounded-xl" style="background:var(--surface-elevated);">
                <span><b>${esc(z.von)}</b> → <b>${esc(z.an)}</b> · ${chf(z.chf)}</span>
                <button onclick="AdminApp.settle(${i})" class="px-2.5 py-1 rounded-full text-[11px] font-semibold text-black bg-[#30D158]">✓ Bezahlt</button>
              </div>`).join('') : `<div class="text-xs" style="color:var(--text-muted);">${ausg.length ? '✓ Alles ausgeglichen.' : 'Noch keine Ausgaben.'}</div>`}
          </div>
          <h3 class="text-sm font-semibold mt-5 mb-2">Mitreisende</h3>
          <div class="flex gap-2">
            <input id="cost-members" value="${esc(mem.join(', '))}" class="admin-input" placeholder="Namen, mit Komma getrennt" />
            <button onclick="AdminApp.setMembers()" class="admin-btn shrink-0">OK</button>
          </div>
          <div class="text-[10px] mt-1" style="color:var(--text-muted);">Namen bleiben verschlüsselt. «Gemeinsam» ist die gemeinsame Kasse.</div>
        </div>
        <div>
          <h3 class="text-sm font-semibold mb-2">Nach Kategorie</h3>
          ${Object.keys(byCat).length ? Object.entries(byCat).sort((a, c) => c[1] - a[1]).map(([c, v]) => `
            <div class="flex items-center gap-3 py-1 text-xs">
              <div class="w-36 shrink-0 truncate">${esc(c)}</div>
              <div class="flex-1"><div class="cost-bar" style="width:${Math.max(2, v / catMax * 100)}%;"></div></div>
              <div class="w-28 text-right" style="font-variant-numeric:tabular-nums;">${chf(v)}</div>
            </div>`).join('') : '<div class="text-xs" style="color:var(--text-muted);">Noch keine Einträge.</div>'}
          <h3 class="text-sm font-semibold mt-5 mb-2 flex items-center gap-2">Wechselkurse <span class="font-normal" style="color:var(--text-muted);">(CHF pro Einheit${b.kurseStand ? ', EZB ' + esc(b.kurseStand) : ''})</span>
            <button onclick="AdminApp.fetchRates()" class="ml-auto px-2.5 py-1 rounded-full text-[11px] font-semibold" style="background:var(--pill-res-bg);">↻ EZB-Kurse</button></h3>
          <div class="flex flex-wrap gap-2">
            ${curs.filter(c => c !== 'CHF').map(c => `
              <label class="text-xs flex items-center gap-1.5">${c}
                <input type="number" step="any" min="0" value="${b.kurse[c]}" onchange="AdminApp.setRate('${c}', this.value)" class="admin-input" style="width:110px; padding:6px 8px;" />
              </label>`).join('')}
          </div>
        </div>
      </div>

      <div id="cost-form-wrap">
        <h3 class="text-sm font-semibold mb-2">${ed ? (isTransfer(ed) ? 'Ausgleichszahlung bearbeiten' : 'Ausgabe bearbeiten') : 'Neue Ausgabe'}</h3>
        <form id="cost-form" class="grid grid-cols-2 md:grid-cols-8 gap-2 items-end">
          <input name="datum" type="date" value="${esc(d0.datum || stageDate(d0.etappe) || new Date().toISOString().slice(0, 10))}" class="admin-input md:col-span-1" required />
          <select name="etappe" class="admin-input md:col-span-1"><option value="">Etappe —</option>${STAGES.map(s => `<option value="${s.id}" ${d0.etappe === s.id ? 'selected' : ''}>${s.label} · ${s.date}</option>`).join('')}</select>
          <select name="kategorie" class="admin-input md:col-span-1">${opt(isTransfer(d0) ? ['Ausgleich'] : CATEGORIES, d0.kategorie || CATEGORIES[0])}</select>
          <input name="beschreibung" value="${esc(d0.beschreibung || '')}" placeholder="Beschreibung (z. B. TGV Zürich–Paris)" class="admin-input col-span-2 md:col-span-2" />
          <input name="betrag" type="number" step="any" min="0" value="${d0.betrag ?? ''}" placeholder="Betrag" class="admin-input" required />
          <select name="waehrung" class="admin-input">${opt(curs, d0.waehrung || DEFAULT_CUR)}</select>
          <label class="text-[10px]" style="color:var(--text-muted);">Bezahlt von<select name="bezahltVon" class="admin-input">${opt(payers(), d0.bezahltVon || mem[0] || 'Gemeinsam')}</select></label>
          ${isTransfer(d0) ? `<label class="col-span-2 text-[10px]" style="color:var(--text-muted);">an<select name="an" class="admin-input">${opt(mem, d0.an)}</select></label>` : `
          <div class="col-span-2 md:col-span-8 p-3 rounded-xl space-y-2" style="background:var(--surface-elevated);">
            <div class="flex flex-wrap items-center gap-3 text-xs">
              <span class="font-semibold">Aufteilen</span>
              ${[['gleich', 'gleich'], ['anteile', 'nach Anteilen'], ['betraege', 'nach Beträgen']].map(([v, l]) => `<label class="flex items-center gap-1"><input type="radio" name="modus" value="${v}" ${modus === v ? 'checked' : ''} onchange="AdminApp.modusChanged()" /> ${l}</label>`).join('')}
            </div>
            <div class="flex flex-wrap gap-2">
              ${mem.map(p => `
                <label class="flex items-center gap-1.5 text-xs px-2 py-1 rounded-lg" style="border:1px solid var(--hairline);">
                  <input type="checkbox" name="teil" value="${esc(p)}" ${tp.includes(p) ? 'checked' : ''} /> ${esc(p)}
                  <input type="number" step="any" min="0" name="wert_${esc(p)}" value="${(t.werte || {})[p] ?? (modus === 'betraege' ? '' : 1)}" class="admin-input cost-wert" style="width:74px; padding:4px 6px; ${modus === 'gleich' ? 'display:none;' : ''}" />
                </label>`).join('')}
            </div>
          </div>
          <label class="col-span-2 md:col-span-3 text-[10px]" style="color:var(--text-muted);">Lokal (Kulinarik)
            <select name="lokal" onchange="AdminApp.lokalChanged(this.value)" class="admin-input"><option value="">—</option>${lokOpts}</select></label>
          ${d0.anreise ? `<input type="hidden" name="anreise" value="${esc(d0.anreise)}" />` : ''}
          ${stays.length ? `<label class="col-span-2 md:col-span-2 text-[10px]" style="color:var(--text-muted);">Hotel
            <select name="hotel" class="admin-input"><option value="">—</option>${hotOpts}</select></label>` : ''}`}
          <label class="col-span-2 md:col-span-${stays.length ? 3 : 5} text-[10px]" style="color:var(--text-muted);">Ort und Position (Breite, Länge oder Karten-Link)
            <span class="flex gap-1">
              <input name="ort" value="${esc(d0.ort || '')}" placeholder="Ort" class="admin-input" />
              <input name="coords" value="${Array.isArray(d0.coords) ? d0.coords[1] + ', ' + d0.coords[0] : ''}" placeholder="48.85, 2.35" class="admin-input" />
              <button type="button" onclick="AdminApp.hereCoords()" title="Aktuelle Position" class="shrink-0 px-2.5 rounded-full text-xs" style="background:var(--pill-res-bg);">📍</button>
            </span></label>
          <div class="col-span-2 md:col-span-8 flex flex-wrap gap-2">
            <button class="admin-btn">${ed ? 'Übernehmen' : '+ Hinzufügen'}</button>
            ${ed || draft ? '<button type="button" onclick="AdminApp.cancelEdit()" class="admin-btn" style="background:var(--pill-res-bg); color:var(--text);">Abbrechen</button>' : ''}
          </div>
        </form>
      </div>

      <div class="overflow-x-auto">
        <table class="cost-table w-full text-xs">
          <thead><tr><th>Datum</th><th>Etappe</th><th>Kategorie</th><th>Beschreibung</th><th class="num">Betrag</th><th class="num">CHF</th><th>Bezahlt von</th><th>Aufteilung</th><th>Ort</th><th></th></tr></thead>
          <tbody>
            ${list.map(k => {
              const c = costCoords(k);
              return `
              <tr style="${isTransfer(k) ? 'opacity:.7;' : ''}">
                <td>${esc(k.datum)}</td>
                <td>${esc(stageLabel(k.etappe))}</td>
                <td>${esc(k.kategorie)}</td>
                <td class="max-w-[220px] truncate">${k.lokal ? '🍽️ ' : ''}${k.hotel ? '🛏️ ' : ''}${k.anreise ? '🚄 ' : ''}${esc(k.beschreibung || '')}</td>
                <td class="num">${Number(k.betrag).toLocaleString('de-CH')} ${esc(k.waehrung)}</td>
                <td class="num">${chf(toChf(k))}</td>
                <td>${esc(k.bezahltVon)}</td>
                <td class="max-w-[160px] truncate">${esc(teilenText(k))}</td>
                <td>${c && !isTransfer(k) ? `<button onclick="AdminApp.showCostOnMap('${k.id}')" title="${esc(c.wo)}">📍</button>` : ''}</td>
                <td class="num">
                  <button onclick="AdminApp.editCost('${k.id}')" title="Bearbeiten">✎</button>
                  <button onclick="AdminApp.deleteCost('${k.id}')" title="Löschen" class="ml-2 text-[#ff453a]">✕</button>
                </td>
              </tr>`; }).join('') || '<tr><td colspan="10" style="color:var(--text-muted);">Noch keine Kosten erfasst.</td></tr>'}
          </tbody>
        </table>
      </div>`;

    $('cost-form').addEventListener('submit', ev => {
      ev.preventDefault();
      const f = new FormData(ev.target);
      const coords = parseCoords(f.get('coords'));
      if (coords === undefined) return showToast('Position nicht erkannt: «Breite, Länge» oder einen Karten-Link eintragen.');
      const entry = {
        id: editId || uid(),
        datum: f.get('datum'),
        etappe: f.get('etappe'),
        kategorie: f.get('kategorie'),
        beschreibung: String(f.get('beschreibung') || '').trim(),
        betrag: Number(f.get('betrag')),
        waehrung: f.get('waehrung'),
        bezahltVon: f.get('bezahltVon')
      };
      if (!(entry.betrag >= 0)) return showToast('Bitte einen gültigen Betrag eingeben.');
      if (isTransfer(d0)) { entry.typ = 'ausgleich'; entry.an = f.get('an'); }
      else {
        const m = f.get('modus') || 'gleich';
        const personen = f.getAll('teil');
        if (!personen.length) return showToast('Mindestens eine Person zum Aufteilen wählen.');
        const teilen = { modus: m, personen };
        if (m !== 'gleich') {
          teilen.werte = {};
          personen.forEach(p => { teilen.werte[p] = Number(f.get('wert_' + p)) || 0; });
          if (m === 'betraege') {
            const sum = Object.values(teilen.werte).reduce((a, v) => a + v, 0);
            if (Math.abs(sum - entry.betrag) > 0.011) return showToast(`Die Beträge ergeben ${sum.toLocaleString('de-CH')}, die Ausgabe ${entry.betrag.toLocaleString('de-CH')}.`);
          }
        }
        const allEqual = m === 'gleich' && personen.length === members().length;
        if (!allEqual) entry.teilen = teilen;
        if (f.get('lokal')) entry.lokal = f.get('lokal');
        if (f.get('hotel')) entry.hotel = f.get('hotel');
        if (f.get('anreise')) entry.anreise = f.get('anreise');
      }
      const ort = String(f.get('ort') || '').trim();
      if (ort) entry.ort = ort;
      if (coords) entry.coords = coords;
      if (editId) b.kosten = b.kosten.map(k => (k.id === editId ? entry : k));
      else b.kosten.push(entry);
      editId = null; draft = null;
      setDirty(true);
      afterCostChange();
    });
    setDirty(costsDirty);
  }
  function afterCostChange() {
    renderCosts();
    refreshCostPins();
    if (typeof afterLokaleChange === 'function') afterLokaleChange(true);
  }

  function openCosts(toForm) {
    if (!requireSession()) return;
    $('modal-costs').classList.remove('hidden');
    renderCosts();
    if (toForm) setTimeout(() => { const w = $('cost-form-wrap'); if (w) w.scrollIntoView({ block: 'start', behavior: 'smooth' }); }, 60);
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
    if (d.anreise) {
      const l = ANREISE.find(x => x.id === d.anreise);
      if (l) {
        d.etappe = d.etappe || l.stage || '';
        d.datum = d.datum || l.datum;
        d.beschreibung = d.beschreibung || `${l.nummer || (ANREISE_ARTEN[l.art] || {}).label || ''} ${l.von}${l.nach && l.nach !== l.von ? '–' + l.nach : ''}`.trim();
        d.kategorie = d.kategorie || (l.art === 'flug' && CATEGORIES.find(c => /Flug|Flüge/.test(c))) || (l.art === 'mietauto' && CATEGORIES.find(c => /Mietauto|miete/.test(c))) || CATEGORIES.find(c => /Anreise/.test(c)) || CATEGORIES[0];
      }
    }
    if (d.kategorie && !CATEGORIES.includes(d.kategorie)) d.kategorie = CATEGORIES.find(c => c.startsWith(d.kategorie.slice(0, 4))) || CATEGORIES[0];
    editId = null;
    draft = d;
    openCosts(true);
  }
  function closeCosts() {
    if (costsDirty && !confirm('Es gibt ungespeicherte Änderungen. Trotzdem schliessen?')) return;
    $('modal-costs').classList.add('hidden');
  }
  async function saveCosts() {
    if (!requireSession()) return;
    const btn = $('btn-costs-save');
    btn.disabled = true; btn.textContent = 'Speichere …';
    try {
      await saveBundle(`Kosten: ${session.bundle.kosten.length} Einträge (verschlüsselt)`);
      setDirty(false);
      showToast('Kosten verschlüsselt gespeichert.');
    } catch (e) {
      showToast('Speichern fehlgeschlagen: ' + e.message);
    } finally {
      btn.disabled = false; btn.textContent = '🔒 Speichern';
    }
  }
  function exportCsv() {
    if (!requireSession()) return;
    const q = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const mem = members();
    const rows = [['Datum', 'Etappe', 'Kategorie', 'Beschreibung', 'Betrag', 'Währung', 'CHF', 'Bezahlt von', 'Aufteilung', ...mem.map(p => 'Anteil ' + p + ' CHF'), 'Lokal', 'Ort', 'Breite', 'Länge']]
      .concat(session.bundle.kosten.map(k => {
        const sh = sharesOf(k), c = costCoords(k) || {};
        const l = k.lokal && LOKALE.find(x => x.id === k.lokal);
        return [k.datum, k.etappe, k.kategorie, k.beschreibung, k.betrag, k.waehrung, toChf(k).toFixed(2), k.bezahltVon, teilenText(k),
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
      name: `${TRIP.title} ${TRIP.subtitle || ''}`.trim(), currency: 'CHF', exportiert: new Date().toISOString(),
      participants: members().map(p => ({ name: p })),
      expenses: session.bundle.kosten.map(k => {
        const t = k.teilen || {}, sh = sharesOf(k), c = costCoords(k);
        return {
          title: k.beschreibung || k.kategorie, expenseDate: k.datum, category: k.kategorie,
          isReimbursement: isTransfer(k), paidBy: k.bezahltVon,
          originalAmount: Number(k.betrag), originalCurrency: k.waehrung, conversionRate: Number(session.bundle.kurse[k.waehrung] ?? 0),
          amountChf: Math.round(toChf(k) * 100) / 100,
          splitMode: isTransfer(k) ? 'BY_AMOUNT' : (mode[t.modus] || 'EVENLY'),
          paidFor: Object.entries(sh).map(([p, v]) => ({ participant: p, amountChf: Math.round(v * 100) / 100, ...(t.werte && t.werte[p] != null ? { shares: t.werte[p] } : {}) })),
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
  async function fetchRates() {
    try {
      const r = await fetch('https://api.frankfurter.dev/v1/latest?base=CHF');
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      const k = session.bundle.kurse, done = [], skip = [];
      Object.keys(k).forEach(c => {
        if (c === 'CHF') return;
        if (j.rates && j.rates[c]) { k[c] = Math.round(1 / j.rates[c] * 1e6) / 1e6; done.push(c); } else skip.push(c);
      });
      session.bundle.kurseStand = j.date;
      setDirty(true); afterCostChange();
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
      <p class="text-[11px] mt-3" style="color:var(--text-muted);">Preise als Ausgabe erfassen (💰 Kosten): die bleiben verschlüsselt.</p>`;
    $('modal-lokal').classList.remove('hidden');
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
  function editHotel(stayId) {
    if (!requireSession()) return;
    const st = hotelStays().find(x => x.id === stayId);
    if (!st) return;
    hotelEditId = stayId;
    const i = st.info;
    $('lokal-title').textContent = `🛏️ ${st.label} · ${st.ort}`;
    $('lokal-body').innerHTML = `
      <div class="space-y-2">
        <label class="block text-xs" style="color:var(--text-muted);">Hotel<input id="ht-name" class="admin-input mt-1" value="${esc(i.name || '')}" placeholder="Name des Hotels" /></label>
        <label class="block text-xs" style="color:var(--text-muted);">Link<input id="ht-link" class="admin-input mt-1" value="${esc(i.link || '')}" placeholder="https://www.booking.com/hotel/…" /></label>
        <label class="block text-xs" style="color:var(--text-muted);">Position (Breite, Länge oder Karten-Link)<input id="ht-coords" class="admin-input mt-1" value="${i.coords ? i.coords[1] + ', ' + i.coords[0] : ''}" /></label>
        <label class="block text-xs" style="color:var(--text-muted);">Status<select id="ht-status" class="admin-input mt-1">${Object.entries(HOTEL_STATUS).map(([k, v]) => `<option value="${k}" ${k === (i.status || 'offen') ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
        <label class="block text-xs" style="color:var(--text-muted);">Notiz (öffentlich)<textarea id="ht-notiz" rows="2" maxlength="300" class="admin-input mt-1">${esc(i.notiz || '')}</textarea></label>
        <p class="text-[11px]" style="color:var(--text-muted);">Preise nicht hier, sondern als Ausgabe (💰 Kosten, Kategorie Unterkunft): die bleiben verschlüsselt.</p>
      </div>
      <div class="flex justify-end gap-2 mt-4">
        <button onclick="closeModal('modal-lokal')" class="px-3.5 py-2 rounded-full text-xs font-semibold" style="background:var(--pill-res-bg);">Abbrechen</button>
        <button id="ht-save" onclick="AdminApp.saveHotel()" class="admin-btn">Speichern</button>
      </div>`;
    $('modal-lokal').classList.remove('hidden');
  }
  async function saveHotel() {
    const coords = parseCoords($('ht-coords').value);
    if (coords === undefined) return showToast('Position nicht erkannt.');
    const link = $('ht-link').value.trim();
    if (link && !/^https?:\/\//.test(link)) return showToast('Der Link muss mit https:// beginnen.');
    const info = { name: $('ht-name').value.trim(), link, status: $('ht-status').value, notiz: $('ht-notiz').value.trim(), coords };
    Object.keys(info).forEach(k => { if (!info[k] || info[k] === 'offen') delete info[k]; });
    const btn = $('ht-save'); btn.disabled = true; btn.textContent = 'Speichere …';
    try {
      await commitHotels(h => { h.aufenthalte = h.aufenthalte || {}; if (Object.keys(info).length) h.aufenthalte[hotelEditId] = info; else delete h.aufenthalte[hotelEditId]; return h; },
        `Hotels: ${info.name || 'Aufenthalt'} (${hotelEditId})`);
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
  async function commitHotels(mutate, message) {
    if (!session.bundle.token) throw new Error('Noch kein GitHub-Token hinterlegt. Unter 🔐 «Token ersetzen» eintragen.');
    let cur = { kriterien: {}, aufenthalte: {} };
    try {
      const r = await gh(session.bundle.token, repoPath(`/contents/data/hotels.json?ref=${REPO.branch}`));
      cur = JSON.parse(dec.decode(b64ToBytes(r.content.replace(/\n/g, ''))));
    } catch (e) { if (!/GitHub 404/.test(e.message)) throw e; }
    const next = mutate(cur);
    await commitFiles(session.bundle.token, [{ path: 'data/hotels.json', base64: utf8B64(JSON.stringify(next, null, 1) + '\n') }], message);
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
  window.AdminApp = {
    openCosts, closeCosts, saveCosts, exportCsv, publishPhotos, openSettings, changePassword, replaceToken, logout,
    requestDelete, submitDelete, withdrawDelete, rejectDelete, approveDelete, openDeleteRequests,
    editLokal, findLokal, saveLokal, deleteLokal,
    exportJson, fetchRates, newCost, costBadge, editAnreise, saveAnreise, deleteAnreise,
    anbieterOptions: art => '<option value="">— später wählen</option>' + anbieterFor(art).map(([k, a]) => `<option value="${k}">${esc(a.name)}</option>`).join(''), stageCostsHtml, editHotel, saveHotel, saveHotelCriteria,
    settle(i) {
      const z = settlements(balances().bal)[i];
      if (!z) return;
      session.bundle.kosten.push({ id: uid(), typ: 'ausgleich', datum: new Date().toISOString().slice(0, 10), etappe: '', kategorie: 'Ausgleich',
        beschreibung: `Ausgleich ${z.von} an ${z.an}`, betrag: z.chf, waehrung: 'CHF', bezahltVon: z.von, an: z.an });
      setDirty(true); afterCostChange();
    },
    setMembers() {
      const list = [...new Set($('cost-members').value.split(',').map(x => x.trim()).filter(x => x && x !== 'Gemeinsam'))];
      if (!list.length) return showToast('Mindestens eine Person eintragen.');
      session.bundle.personen = list; setDirty(true); afterCostChange();
    },
    modusChanged() {
      const m = (document.querySelector('#cost-form input[name=modus]:checked') || {}).value;
      document.querySelectorAll('#cost-form .cost-wert').forEach(el => { el.style.display = m === 'gleich' ? 'none' : ''; if (m === 'betraege' && el.value === '1') el.value = ''; if (m === 'anteile' && el.value === '') el.value = '1'; });
    },
    lokalChanged(id) {
      const l = LOKALE.find(x => x.id === id);
      const f = $('cost-form');
      if (!l || !f) return;
      if (!f.beschreibung.value) f.beschreibung.value = `${(LOKAL_ARTEN[l.art] || {}).label || ''} ${l.name}`.trim();
      if (l.stage) f.etappe.value = l.stage;
      if (!f.ort.value) f.ort.value = l.ort || '';
      f.kategorie.value = catForArt(l.art);
      if (!f.datum.value || f.datum.value === new Date().toISOString().slice(0, 10)) f.datum.value = stageDate(l.stage) || f.datum.value;
    },
    hereCoords() {
      if (!navigator.geolocation) return showToast('Standort wird nicht unterstützt.');
      navigator.geolocation.getCurrentPosition(p => {
        $('cost-form').coords.value = `${p.coords.latitude.toFixed(5)}, ${p.coords.longitude.toFixed(5)}`;
      }, e => showToast('Standort nicht verfügbar: ' + e.message), { enableHighAccuracy: true, timeout: 10000 });
    },
    showCostOnMap(id) {
      const k = session.bundle.kosten.find(x => x.id === id), c = k && costCoords(k);
      if (!c) return;
      $('modal-costs').classList.add('hidden');
      selectFilter('costs');
      MapEngine.flyTo(c.coords, 15, true);
    },
    setRate(c, v) { session.bundle.kurse[c] = Number(v) || 0; setDirty(true); renderCosts(); },
    editCost(id, open) { editId = id; draft = null; if (open) openCosts(true); else renderCosts(); },
    cancelEdit() { editId = null; draft = null; renderCosts(); },
    deleteCost(id) {
      const k = session.bundle.kosten.find(x => x.id === id);
      if (!k || !confirm(`Eintrag «${k.beschreibung || k.kategorie}» löschen?`)) return;
      session.bundle.kosten = session.bundle.kosten.filter(x => x.id !== id);
      setDirty(true);
      afterCostChange();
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
