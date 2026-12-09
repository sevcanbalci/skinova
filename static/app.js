'use strict';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pct = (p, d = 0) => `${(p * 100).toFixed(d)}%`;
const initials = (name) => (name || '?').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toLocaleUpperCase('tr')).join('') || '?';
const fmtDate = (ts) => new Date(ts * 1000).toLocaleString('tr-TR', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const fmtTime = (ts) => new Date(ts * 1000).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' });

// Tüm hastalar için tek, cinsiyetsiz avatar (baş + omuz silueti).
const PATIENT_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="9" r="4"/><path d="M4.5 20.5c1.2-3.6 4-5.5 7.5-5.5s6.3 1.9 7.5 5.5"/></svg>';

async function api(path, opts = {}) {
  const init = { credentials: 'same-origin', ...opts };
  if (opts.json !== undefined) {
    init.method = init.method || 'POST';
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(opts.json);
  }
  const res = await fetch(path, init);
  let data = null;
  try { data = await res.json(); } catch { /* boş yanıt */ }
  if (res.status === 401 && path !== '/api/login') { showLogin(); throw new Error('Oturum açılmamış'); }
  if (!res.ok) throw new Error((data && data.detail) || `Hata ${res.status}`);
  return data;
}

function toast(text) {
  const t = $('#toast');
  t.textContent = text;
  t.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add('hidden'), 2600);
}

/* ================= oturum ================= */
let me = null;

function showLogin() {
  $('#app').classList.add('hidden');
  $('#login-view').classList.remove('hidden');
}

function showApp(doctor) {
  me = doctor;
  $('#login-view').classList.add('hidden');
  $('#app').classList.remove('hidden');
  renderUser();
  loadModel();
  loadRecent();
  resetAnalysis();
}

function paintAvatar(el) {
  if (me.avatar_url) {
    el.classList.add('photo');
    el.innerHTML = `<img src="${me.avatar_url}" alt="${esc(me.name)}">`;
  } else {
    el.classList.remove('photo');
    el.textContent = initials(me.name.replace(/^dr\.?\s*/i, ''));
  }
}

function renderUser() {
  $('#user-name').textContent = me.name;
  $('#user-title').textContent = me.title || me.email;
  paintAvatar($('#user-avatar'));
  paintAvatar($('#settings-avatar'));
  $('#avatar-remove').classList.toggle('hidden', !me.avatar_url);
}

$('#avatar-pick').addEventListener('click', () => $('#avatar-input').click());
$('#avatar-input').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const fd = new FormData();
  fd.append('file', file);
  try { me = await api('/api/me/avatar', { method: 'POST', body: fd }); renderUser(); toast('Profil fotoğrafı güncellendi'); }
  catch (err) { toast(err.message); }
  e.target.value = '';
});
$('#avatar-remove').addEventListener('click', async () => {
  try { me = await api('/api/me/avatar', { method: 'DELETE' }); renderUser(); toast('Profil fotoğrafı kaldırıldı'); }
  catch (err) { toast(err.message); }
});

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  $('#login-error').textContent = '';
  try {
    showApp(await api('/api/login', { json: { email: f.get('email'), password: f.get('password') } }));
    e.target.reset();
  } catch (err) { $('#login-error').textContent = err.message; }
});

$('#logout-btn').addEventListener('click', async () => {
  await api('/api/logout', { method: 'POST' }).catch(() => {});
  showLogin();
});

/* ================= gezinme ================= */
function go(view) {
  $$('.nav button').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  ['analysis', 'records', 'settings'].forEach((v) => $(`#view-${v}`).classList.toggle('hidden', v !== view));
  if (view === 'records') loadRecords();
  if (view === 'settings') fillSettings();
}
$$('.nav button').forEach((b) => b.addEventListener('click', () => go(b.dataset.view)));
$$('[data-goto]').forEach((b) => b.addEventListener('click', () => go(b.dataset.goto)));

/* ================= model bilgisi ================= */
let modelInfo = null;
async function loadModel() {
  const info = await api('/api/model').catch(() => null);
  if (!info) return;
  if (info.status === 'loading') { setTimeout(loadModel, 2000); $('#model-badge').textContent = 'yükleniyor'; return; }
  if (info.status === 'error') { $('#model-badge').textContent = 'hata'; $('#model-badge').className = 'badge danger'; $('#model-stats').innerHTML = `<p class="small">${esc(info.error)}</p>`; return; }
  modelInfo = info;
  const ext = info.metrics.external_test;
  $('#model-badge').textContent = `${info.name} · ${info.version}`;
  $('#ph-model').textContent = `${info.name} (${info.version})`;
  $('#model-stats').innerHTML = `
    <div><small>Dış test F1</small><b>${ext.macro_f1.toFixed(3)}</b></div>
    <div><small>Balanced acc.</small><b>${ext.balanced_accuracy.toFixed(3)}</b></div>
    <div><small>Melanom recall</small><b>${ext.mel_recall.toFixed(2)}</b></div>
    <div><small>Test görüntüsü</small><b>${ext.n}</b></div>`;
}

/* ================= son kayıtlar ================= */
function patientItem(r, active = false) {
  const d = r.decision.normal;
  return `<li data-id="${r.id}" class="${active ? 'active' : ''}">
    <div class="avatar patient">${PATIENT_ICON}</div>
    <div><b>${esc(r.patient_name)}</b><small>${esc(d.name)} · ${fmtTime(r.saved)}</small></div>
    ${r.uncertain ? '<span class="pl-right badge warn">belirsiz</span>' : ''}
  </li>`;
}

async function loadRecent() {
  const rows = await api('/api/records').catch(() => []);
  const today = new Date().toDateString();
  $('#today-count').textContent = `${rows.filter((r) => new Date(r.saved * 1000).toDateString() === today).length} bugün`;
  $('#recent-list').innerHTML = rows.length ? rows.slice(0, 6).map((r) => patientItem(r)).join('') : '<li class="empty">Henüz kayıt yok.</li>';
  $$('#recent-list li[data-id]').forEach((li) => li.addEventListener('click', () => { go('records'); openRecord(li.dataset.id); }));
}

/* ================= analiz ================= */
let current = null; // {id, result..., mode, view, cams:{}}

function resetAnalysis() {
  current = null;
  $('#dropzone').classList.remove('hidden');
  $('#viewer').classList.add('hidden');
  $('#ph-name').textContent = 'Yeni hasta';
  $('#ph-avatar').innerHTML = PATIENT_ICON;
  $('#ph-avatar').className = 'avatar big patient';
  setStatus('Görüntü bekleniyor', 'neutral');
  $('#ph-date').textContent = new Date().toLocaleDateString('tr-TR', { day: '2-digit', month: 'long', year: 'numeric' });
  $('#conf-val').textContent = '—'; $('#mal-val').textContent = '—';
  $('#conf-bar').style.width = '0'; $('#mal-bar').style.width = '0';
  $('#conf-mark').style.display = 'none';
  $('#conf-badge').textContent = '—'; $('#conf-badge').className = 'badge neutral';
  ['#patient-name', '#patient-note', '#save-btn'].forEach((s) => { $(s).disabled = true; });
  $('#patient-name').value = ''; $('#patient-note').value = '';
  $('#file-input').value = ''; $('#capture-input').value = '';
  resetChat();
}

function setStatus(text, cls = '') {
  const b = $('#ph-status');
  b.textContent = text;
  b.className = `badge ${cls}`;
}

async function analyzeFile(file) {
  if (!file) return;
  if (!file.type.startsWith('image/')) { toast('Lütfen bir görüntü dosyası seçin'); return; }
  $('#loading').classList.remove('hidden');
  setStatus('Analiz ediliyor', 'warn');
  const fd = new FormData();
  fd.append('file', file);
  try {
    const res = await api('/api/analyze', { method: 'POST', body: fd });
    current = { ...res, mode: 'normal', view: 'orig', cams: { [res.gradcam_class]: res.gradcam_url } };
    renderAnalysis();
    setStatus('Kaydedilmedi', 'neutral');
    ['#patient-name', '#patient-note', '#save-btn'].forEach((s) => { $(s).disabled = false; });
    $('#patient-name').focus();
    chatContext();
  } catch (err) {
    toast(err.message);
    setStatus('Hata', 'danger');
  } finally {
    $('#loading').classList.add('hidden');
  }
}

function renderAnalysis() {
  const r = current;
  $('#dropzone').classList.add('hidden');
  $('#viewer').classList.remove('hidden');
  renderImage();

  const decision = r.decision[r.mode];
  const top3 = r.probs.slice(0, 3);
  const rows = top3.map((p, i) => `
    <div class="fc-row ${p.code === decision.code ? 'top' : ''}">
      <span class="num">${String(i + 1).padStart(2, '0')}</span>
      <div><b>${esc(p.name)}</b><small>${p.code}${p.malignant ? ' · kötü huylu olabilir' : ' · iyi huylu'}</small></div>
      <span class="pct">${pct(p.p)}</span>
    </div>`).join('');
  let notes = '';
  if (r.decision.tarama.code !== r.decision.normal.code && r.mode === 'tarama') {
    notes += `<div class="fc-note danger">Melanom olasılığı tarama eşiğini (${r.mel_threshold.toFixed(2)}) geçtiği için melanom olarak işaretlendi.</div>`;
  } else if (r.decision.tarama.code !== r.decision.normal.code) {
    notes += `<div class="fc-note danger">Tarama modunda sonuç <b>Melanom</b> olur (eşik ${r.mel_threshold.toFixed(2)}).</div>`;
  }
  if (r.uncertain) notes += `<div class="fc-note">Model emin değil (${r.confidence.toFixed(2)} &lt; ${r.uncertain_below}). Klinik değerlendirme önerilir.</div>`;
  $('#float-card').innerHTML = `
    <div class="fc-modes"><button data-m="normal" class="${r.mode === 'normal' ? 'active' : ''}">Normal</button><button data-m="tarama" class="${r.mode === 'tarama' ? 'active' : ''}">Tarama (melanom)</button></div>
    ${rows}${notes}`;
  $$('#float-card .fc-modes button').forEach((b) => b.addEventListener('click', () => { current.mode = b.dataset.m; renderAnalysis(); }));

  // başlık
  const dec = decision;
  if (!$('#patient-name').value) $('#ph-name').textContent = dec.name;

  // istatistikler
  $('#conf-val').textContent = pct(r.confidence);
  $('#conf-bar').style.width = pct(r.confidence, 1);
  if (r.uncertain_below) { $('#conf-mark').style.display = 'block'; $('#conf-mark').style.left = pct(r.uncertain_below, 1); }
  $('#conf-badge').textContent = r.uncertain ? 'belirsiz' : 'emin';
  $('#conf-badge').className = `badge ${r.uncertain ? 'warn' : 'ok'}`;
  $('#conf-bar').classList.toggle('unsure', r.uncertain);
  $('#mal-val').textContent = pct(r.malignant_prob);
  $('#mal-bar').style.width = pct(r.malignant_prob, 1);
  $('#mal-badge').className = `badge ${r.malignant_prob >= 0.5 ? 'danger' : 'neutral'}`;

  // ısı haritası sınıf seçimi
  const sel = $('#cam-class');
  sel.innerHTML = r.probs.map((p) => `<option value="${p.code}">${esc(p.name)} (${pct(p.p)})</option>`).join('');
  sel.value = current.camClass || r.gradcam_class;
}

async function renderImage() {
  const r = current;
  const isCam = r.view === 'cam';
  $$('#view-toggle button').forEach((b) => b.classList.toggle('active', b.dataset.v === r.view));
  $('#cam-class').classList.toggle('hidden', !isCam);
  if (!isCam) { $('#viewer-img').src = r.image_url; return; }
  const cls = r.camClass || r.gradcam_class;
  if (!r.cams[cls]) {
    $('#loading').classList.remove('hidden');
    try { r.cams[cls] = (await api(`/api/analyses/${r.id}/gradcam/${cls}`)).url; }
    catch (err) { toast(err.message); return; }
    finally { $('#loading').classList.add('hidden'); }
  }
  $('#viewer-img').src = r.cams[cls];
}

$$('#view-toggle button').forEach((b) => b.addEventListener('click', () => { if (current) { current.view = b.dataset.v; renderImage(); } }));
$('#cam-class').addEventListener('change', (e) => { current.camClass = e.target.value; renderImage(); });

// yükleme yolları
const dz = $('#dropzone');
$('#pick-btn').addEventListener('click', () => $('#file-input').click());
$('#file-input').addEventListener('change', (e) => analyzeFile(e.target.files[0]));
$('#capture-input').addEventListener('change', (e) => analyzeFile(e.target.files[0]));
['dragenter', 'dragover'].forEach((ev) => $('#stage').addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('over'); }));
['dragleave', 'drop'].forEach((ev) => $('#stage').addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove('over'); }));
$('#stage').addEventListener('drop', (e) => { const f = e.dataTransfer.files[0]; if (f) { resetAnalysis(); analyzeFile(f); } });
document.addEventListener('paste', (e) => {
  if ($('#view-analysis').classList.contains('hidden')) return;
  const item = [...(e.clipboardData?.items || [])].find((i) => i.type.startsWith('image/'));
  if (item) { resetAnalysis(); analyzeFile(item.getAsFile()); }
});
$('#new-btn').addEventListener('click', resetAnalysis);

// kamera
let stream = null;
async function openCamera() {
  const isTouch = matchMedia('(pointer: coarse)').matches;
  if (isTouch || !navigator.mediaDevices?.getUserMedia) { $('#capture-input').click(); return; }
  $('#camera-modal').classList.remove('hidden');
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment', width: { ideal: 1920 } } });
    $('#cam-video').srcObject = stream;
    $('#cam-msg').textContent = 'Dermatoskop adaptörlü telefon veya kamera kullanın.';
  } catch {
    $('#cam-msg').textContent = 'Kameraya erişilemedi. "Telefondan dosya seç" ile devam edebilirsiniz.';
  }
}
function closeCamera() {
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  $('#camera-modal').classList.add('hidden');
}
$('#camera-btn').addEventListener('click', openCamera);
$('#camera-btn-2').addEventListener('click', openCamera);
$('#cam-close').addEventListener('click', closeCamera);
$('#cam-file').addEventListener('click', () => { closeCamera(); $('#capture-input').click(); });
$('#cam-shot').addEventListener('click', () => {
  const v = $('#cam-video');
  if (!v.videoWidth) return;
  const c = document.createElement('canvas');
  c.width = v.videoWidth; c.height = v.videoHeight;
  c.getContext('2d').drawImage(v, 0, 0);
  c.toBlob((blob) => { closeCamera(); resetAnalysis(); analyzeFile(new File([blob], 'kamera.jpg', { type: 'image/jpeg' })); }, 'image/jpeg', 0.92);
});

// kaydet
$('#patient-name').addEventListener('input', (e) => {
  if (!current) return;
  $('#ph-name').textContent = e.target.value || current.decision[current.mode].name;
});
$('#save-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!current) return;
  const name = $('#patient-name').value.trim();
  try {
    await api(`/api/analyses/${current.id}/save`, { json: { patient_name: name, note: $('#patient-note').value } });
    setStatus('Kaydedildi', 'ok');
    toast(`${name} kayıtlara eklendi`);
    loadRecent();
  } catch (err) { toast(err.message); }
});

/* ================= sohbet ================= */
let chat = [];

async function loadChatStatus() {
  const s = await api('/api/chat/status').catch(() => null);
  const online = s?.mode === 'claude';
  $('#chat-sub').innerHTML = online
    ? '<span class="dot ok"></span> Claude bağlı'
    : '<span class="dot warn"></span> Çevrimdışı mod';
}

function resetChat() {
  loadChatStatus();
  chat = [];
  $('#chat-body').innerHTML = '';
  addBot('Merhaba, ben teknik asistanınızım. Bir görüntü analiz ettiğinizde sonucu, olasılıkları ve ısı haritasını birlikte yorumlayabiliriz.', null, false);
}

function addBot(text, source, store = true) {
  const html = esc(text).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
  const src = source === 'offline' ? '<span class="src">çevrimdışı yanıt</span>' : '';
  $('#chat-body').insertAdjacentHTML('beforeend', `<div class="msg bot">${html}${src}</div>`);
  if (store) chat.push({ role: 'assistant', content: text });
  scrollChat();
}
function addUser(text) {
  $('#chat-body').insertAdjacentHTML('beforeend', `<div class="msg user">${esc(text)}</div>`);
  chat.push({ role: 'user', content: text });
  scrollChat();
}
function scrollChat() { const b = $('#chat-body'); b.scrollTop = b.scrollHeight; }

function chatContext() {
  const r = current;
  $('#chat-body').insertAdjacentHTML('beforeend', `<div class="msg context"><img src="${r.image_url}" alt=""><div><b>Yeni analiz</b><br>${esc(r.decision.normal.name)} · güven ${pct(r.confidence)}</div></div>`);
  scrollChat();
}

async function ask(text) {
  text = text.trim();
  if (!text) return;
  addUser(text);
  $('#chat-text').value = '';
  $('#chat-body').insertAdjacentHTML('beforeend', '<div class="msg bot typing" id="typing">•••</div>');
  scrollChat();
  try {
    const res = await api('/api/chat', { json: { analysis_id: current?.id || null, messages: chat } });
    $('#typing')?.remove();
    addBot(res.reply, res.source);
  } catch (err) {
    $('#typing')?.remove();
    chat.pop();
    addBot(`Yanıt alınamadı: ${err.message}`, null, false);
  }
}
$('#chat-form').addEventListener('submit', (e) => { e.preventDefault(); ask($('#chat-text').value); });
$$('#chat-chips button').forEach((b) => b.addEventListener('click', () => ask(b.textContent)));
$('#chat-clear').addEventListener('click', () => { resetChat(); if (current) chatContext(); });

/* ================= kayıtlar ================= */
let records = [];
let recFilter = 'all';
let openId = null;

async function loadRecords() {
  records = await api(`/api/records?q=${encodeURIComponent($('#rec-search').value)}`).catch(() => []);
  renderRecordList();
}
function renderRecordList() {
  const list = records.filter((r) => recFilter === 'all' || (recFilter === 'high' ? r.decision.normal.malignant || r.decision.tarama.malignant : r.uncertain));
  $('#rec-count').textContent = `${list.length} kayıt`;
  $('#rec-list').innerHTML = list.length ? list.map((r) => patientItem(r, r.id === openId)).join('') : '<li class="empty">Kayıt bulunamadı.</li>';
  $$('#rec-list li[data-id]').forEach((li) => li.addEventListener('click', () => openRecord(li.dataset.id)));
}
let searchT;
$('#rec-search').addEventListener('input', () => { clearTimeout(searchT); searchT = setTimeout(loadRecords, 200); });
$$('#rec-filter button').forEach((b) => b.addEventListener('click', () => {
  recFilter = b.dataset.f;
  $$('#rec-filter button').forEach((x) => x.classList.toggle('active', x === b));
  renderRecordList();
}));

async function openRecord(id) {
  openId = id;
  $$('#rec-list li').forEach((li) => li.classList.toggle('active', li.dataset.id === id));
  const r = await api(`/api/records/${id}`).catch((e) => { toast(e.message); return null; });
  if (!r) return;
  const n = r.decision.normal, t = r.decision.tarama;
  $('#rec-detail').innerHTML = `
    <div class="card patient-head">
      <button class="icon-btn back-btn" id="rec-back" aria-label="Listeye dön"><svg viewBox="0 0 24 24"><path d="M15 18l-6-6 6-6"/></svg></button>
      <div class="avatar big patient">${PATIENT_ICON}</div>
      <div class="ph-main">
        <div class="ph-title"><h2>${esc(r.patient_name)}</h2>${r.uncertain ? '<span class="badge warn">belirsiz</span>' : '<span class="badge ok">emin</span>'}</div>
        <div class="ph-meta">
          <div><span><small>Kayıt tarihi</small><b>${fmtDate(r.saved)}</b></span></div>
          <div><span><small>Model</small><b>${esc(r.model_version)}</b></span></div>
        </div>
      </div>
      <div class="rec-head-actions">
        <button class="btn secondary sm" id="rec-edit"><svg viewBox="0 0 24 24"><path d="M12 20h9M16.5 3.5a2.1 2.1 0 1 1 3 3L7 19l-4 1 1-4z"/></svg><span>Düzenle</span></button>
        <button class="btn danger-ghost" id="rec-delete"><svg viewBox="0 0 24 24"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/></svg><span>Sil</span></button>
      </div>
    </div>
    <form class="card edit-card hidden" id="rec-edit-form">
      <div class="card-head"><h3>Hasta bilgilerini düzenle</h3></div>
      <div class="form-grid one">
        <label>Hasta adı soyadı<input name="patient_name" required maxlength="120" value="${esc(r.patient_name)}"></label>
        <label>Not<textarea name="note" rows="3" maxlength="2000" placeholder="Klinik not, takip bilgisi…">${esc(r.note || '')}</textarea></label>
      </div>
      <div class="form-foot"><span class="form-msg" id="rec-edit-msg"></span><button type="button" class="btn secondary" id="rec-edit-cancel">Vazgeç</button><button class="btn primary">Değişiklikleri kaydet</button></div>
    </form>
    <div class="rec-grid">
      <div class="card">
        <div class="card-head"><h3>Görüntüler</h3></div>
        <div class="rec-images">
          <figure><img src="${r.image_url}" alt="Lezyon"><figcaption>Orijinal</figcaption></figure>
          <figure><img src="${r.gradcam_url}" alt="Isı haritası"><figcaption>Isı haritası · ${esc(n.name)}</figcaption></figure>
        </div>
      </div>
      <div class="card">
        <div class="card-head"><h3>Sonuç</h3><span class="badge ${n.malignant ? 'danger' : 'ok'}">${n.malignant ? 'kötü huylu olabilir' : 'iyi huylu'}</span></div>
        <div class="kv">
          <div><small>Normal mod</small><b>${esc(n.name)}</b></div>
          <div><small>Tarama modu</small><b>${esc(t.name)}</b></div>
          <div><small>Model güveni</small><b>${pct(r.confidence)}</b></div>
          <div><small>Kötü huylu olabilen</small><b>${pct(r.malignant_prob)}</b></div>
        </div>
        <p class="muted small" style="margin:14px 0 6px">Not</p><div class="note-box ${r.note ? '' : 'empty'}">${r.note ? esc(r.note) : 'Not eklenmemiş.'}</div>
      </div>
    </div>
    <div class="card">
      <div class="card-head"><h3>Sınıf olasılıkları</h3></div>
      <table class="prob-table">
        <thead><tr><th>Sınıf</th><th>Kod</th><th>Olasılık</th><th></th></tr></thead>
        <tbody>${r.probs.map((p) => `<tr><td>${esc(p.name)}</td><td class="muted">${p.code}</td><td><div class="mini"><div class="${p.malignant ? 'high' : ''}" style="width:${pct(p.p, 1)}"></div></div></td><td><b>${pct(p.p, 1)}</b></td></tr>`).join('')}</tbody>
      </table>
    </div>`;
  $('#view-records').classList.add('detail-open');
  $('#rec-back').addEventListener('click', closeRecord);
  $('#rec-delete').addEventListener('click', () => removeRecord(r));
  const form = $('#rec-edit-form');
  $('#rec-edit').addEventListener('click', () => {
    form.classList.toggle('hidden');
    if (!form.classList.contains('hidden')) form.elements.patient_name.focus();
  });
  $('#rec-edit-cancel').addEventListener('click', () => {
    form.reset();
    form.classList.add('hidden');
  });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = form.elements.patient_name.value.trim();
    if (!name) { formMsg('#rec-edit-msg', 'Hasta adı boş olamaz', false); return; }
    try {
      await api(`/api/records/${r.id}`, { method: 'PUT', json: { patient_name: name, note: form.elements.note.value } });
      toast('Hasta bilgileri güncellendi');
      await loadRecords();
      loadRecent();
      openRecord(r.id);
    } catch (err) { formMsg('#rec-edit-msg', err.message, false); }
  });
  if (matchMedia('(max-width: 720px)').matches) window.scrollTo({ top: 0, behavior: 'smooth' });
}

function closeRecord() {
  openId = null;
  $('#view-records').classList.remove('detail-open');
  $$('#rec-list li').forEach((li) => li.classList.remove('active'));
  $('#rec-detail').innerHTML = '<div class="card empty-state"><h3>Bir kayıt seçin</h3><p class="muted">Listeden bir hastaya tıklayın.</p></div>';
}

function confirmDialog(text) {
  return new Promise((resolve) => {
    $('#confirm-text').textContent = text;
    $('#confirm-modal').classList.remove('hidden');
    $('#confirm-no').focus();
    const onKey = (e) => { if (e.key === 'Escape') done(false); };
    const done = (ok) => {
      $('#confirm-modal').classList.add('hidden');
      $('#confirm-yes').onclick = $('#confirm-no').onclick = $('#confirm-modal').onclick = null;
      document.removeEventListener('keydown', onKey);
      resolve(ok);
    };
    document.addEventListener('keydown', onKey);
    $('#confirm-yes').onclick = () => done(true);
    $('#confirm-no').onclick = () => done(false);
    $('#confirm-modal').onclick = (e) => { if (e.target.id === 'confirm-modal') done(false); };
  });
}

async function removeRecord(r) {
  const ok = await confirmDialog(`${r.patient_name} adlı hastanın kaydı, fotoğrafı ve analiz sonucu kalıcı olarak silinecek. Bu işlem geri alınamaz.`);
  if (!ok) return;
  try {
    await api(`/api/records/${r.id}`, { method: 'DELETE' });
    toast(`${r.patient_name} kaydı silindi`);
    if (current && current.id === r.id) resetAnalysis();
    closeRecord();
    loadRecords();
    loadRecent();
  } catch (err) { toast(err.message); }
}

/* ================= ayarlar ================= */
function fillSettings() {
  const pf = $('#profile-form');
  ['name', 'email', 'title', 'clinic', 'phone'].forEach((k) => { pf.elements[k].value = me[k] || ''; });
  const nf = $('#notify-form');
  ['email', 'uncertain', 'weekly'].forEach((k) => { nf.elements[k].checked = me.notifications[k]; });
  ['#profile-msg', '#password-msg', '#notify-msg'].forEach((s) => { $(s).textContent = ''; });
}
function formMsg(sel, text, ok) { const m = $(sel); m.textContent = text; m.className = `form-msg ${ok ? 'ok' : 'err'}`; }

$('#profile-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(e.target));
  try { me = await api('/api/me', { method: 'PUT', json: f }); renderUser(); formMsg('#profile-msg', 'Kaydedildi', true); }
  catch (err) { formMsg('#profile-msg', err.message, false); }
});
$('#password-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(e.target));
  if (f.new !== f.again) { formMsg('#password-msg', 'Yeni şifreler aynı değil', false); return; }
  try { await api('/api/me/password', { method: 'PUT', json: { current: f.current, new: f.new } }); e.target.reset(); formMsg('#password-msg', 'Şifre güncellendi', true); }
  catch (err) { formMsg('#password-msg', err.message, false); }
});
$('#notify-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const el = e.target.elements;
  try { me = await api('/api/me/notifications', { method: 'PUT', json: { email: el.email.checked, uncertain: el.uncertain.checked, weekly: el.weekly.checked } }); formMsg('#notify-msg', 'Kaydedildi', true); }
  catch (err) { formMsg('#notify-msg', err.message, false); }
});

/* ================= başlat ================= */
api('/api/me').then(showApp).catch(showLogin);
