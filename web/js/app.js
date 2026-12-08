import { audioCtx, resume, playSamples, stopPlayback, startMic, setWakeLock } from './audio.js';
import { safetyCheck, fft, hann } from './dsp.js';
import { AirSense, lbtWait } from './air.js';
import * as P from './protocol.js';

const $ = id => document.getElementById(id);
const sleep = ms => new Promise(r => setTimeout(r, ms));

const AMP = 0.3;
const REPEAT_MS = 60000;          // every item stays on the air at least this long, for people who join late
const BURST_MS = 5000, TURN_CW = 6;
const QUIET_DB = 10, HEARD_DB = 20;
const IMAGES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif'];
const SHRINK_OVER = 3 * 1024, READ_LIMIT = 8 * 1024 * 1024;

const cfg = Object.assign({ name: '', speed: 'fast', relay: true, toured: false, nodeId: 1 + ((Math.random() * 65534) | 0) },
  JSON.parse(localStorage.getItem('chirp-it') || '{}'));
const save = () => localStorage.setItem('chirp-it', JSON.stringify(cfg));
save();
const log = (...a) => console.debug('[chirp it]', ...a);

// ---------------------------------------------------------------- helpers
function h(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
function btn(cls, text, onclick) { const b = h('button', cls, text); b.type = 'button'; b.onclick = onclick; return b; }
const kb = n => n < 1024 ? `${n} bytes` : n < 1048576 ? `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB` : `${(n / 1048576).toFixed(1)} MB`;
const dur = s => s < 55 ? `${Math.max(1, Math.round(s))} sec` : `${Math.round(s / 60)} min`;
const clock = t => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
let toastT = 0;
function toast(text) {
  const t = $('toast'); t.textContent = text; t.classList.add('show');
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), 2600);
}
function download(bytes, name) {
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
  const a = h('a'); a.href = url; a.download = name || 'file'; document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 20000);
}
function userError(text) { const e = new Error(text); e.userText = text; return e; }
function fail(e, fallback) { log(e); toast(e?.userText || fallback); }

// ---------------------------------------------------------------- saved items
let dbp = null;
const db = () => dbp ??= new Promise((res, rej) => {
  const r = indexedDB.open('chirp-it', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('items', { keyPath: 'id' });
  r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
});
async function store(mode, fn) {
  try {
    const d = await db();
    return await new Promise((res, rej) => {
      const tx = d.transaction('items', mode), r = fn(tx.objectStore('items'));
      tx.oncomplete = () => res(r?.result); tx.onerror = () => rej(tx.error);
    });
  } catch (e) { log(e); return null; }
}
const dbPut = it => store('readwrite', s => s.put(it));
const dbAll = () => store('readonly', s => s.getAll());
const dbClear = () => store('readwrite', s => s.clear());

// Every sound goes through here: the safety check runs first and nothing plays if it fails.
async function play(samples) {
  const c = await resume();
  const rep = safetyCheck(samples, c.sampleRate, P.BAND.lo - 500);
  if (!rep.ok) { log('sound refused:', rep.reason); throw userError('Couldn’t send. Please try again.'); }
  return playSamples(samples);
}

// ---------------------------------------------------------------- listening
class Spectrum {
  constructor(n = 2048, hop = 1024) {
    Object.assign(this, { n, hop, buf: new Float32Array(n), fill: 0, win: hann(n), re: new Float64Array(n), im: new Float64Array(n) });
    let s = 0; for (const w of this.win) s += w;
    this.norm = 4 / (s * s);
  }
  push(x, cb) {
    for (let i = 0; i < x.length;) {
      const take = Math.min(this.n - this.fill, x.length - i);
      this.buf.set(x.subarray(i, i + take), this.fill); this.fill += take; i += take;
      if (this.fill < this.n) continue;
      for (let k = 0; k < this.n; k++) { this.re[k] = this.buf[k] * this.win[k]; this.im[k] = 0; }
      fft(this.re, this.im);
      const db = new Float32Array(this.n / 2 + 1);
      for (let k = 0; k < db.length; k++) db[k] = 10 * Math.log10((this.re[k] ** 2 + this.im[k] ** 2) * this.norm + 1e-20);
      cb(db);
      this.buf.copyWithin(0, this.hop); this.fill = this.n - this.hop;
    }
  }
}

// chans: one entry per mic channel, with its recent level in our band. ch: the channel being decoded.
const L = { mic: null, fs: 0, rx: null, sense: new AirSense(), navs: [], chans: [], ch: 0, selfUntil: 0, hearT: 0, since: 0, starting: null };
const incoming = new Map();

function bandDb(db, binHz) {
  const a = Math.round(P.BAND.lo / binHz), b = Math.round(P.BAND.hi / binHz);
  let s = 0; for (let k = a; k <= b; k++) s += 10 ** (db[k] / 10);
  return 10 * Math.log10(s / (b - a + 1) + 1e-30);
}
const pct = (v, q) => [...v].sort((a, b) => a - b)[Math.min(v.length - 1, Math.floor(q * v.length))];
// How far the band rose between t0 and t1 above how quiet it was just before (dB), or null.
function rise(rows, t0, t1) {
  const on = [], off = [];
  for (const r of rows) {
    if (r.t >= t0 && r.t <= t1) on.push(r.db);
    else if (r.t >= t0 - 3000 && r.t < t0 - 100) off.push(r.db);
  }
  return on.length < 3 || off.length < 3 ? null : pct(on, 0.8) - pct(off, 0.1);
}

function addBusy(ms) {
  const t = performance.now();
  if (t < L.selfUntil) return;
  L.navs = L.navs.filter(u => u > t);
  L.navs.push(t + ms);
}
const airBusy = () => L.sense.busy(P.BAND.lo, P.BAND.hi) || L.navs.some(u => u > performance.now());

function startListening() {
  if (L.mic) return Promise.resolve();
  return L.starting ??= (async () => {
    try {
      const mic = await startMic(onBlock);
      if (!P.supported(mic.rate)) { mic.stop(); throw userError('This device can’t pick up Chirp It.'); }
      Object.assign(L, { fs: mic.rate, chans: [], since: performance.now() });
      L.sense.reset();
      L.rx = new P.ShareRx({
        fs: L.fs, self: cfg.nodeId, onItem, onProgress,
        onSync: () => { addBusy(500); if (performance.now() > L.selfUntil) L.hearT = performance.now(); renderListen(); },
        onBusy: s => addBusy(s * 1000 + 150),
        onHeard: (key, hops, esi) => onHeard(key, hops, esi),
      });
      L.mic = mic;
      log('listening', L.fs, mic.settings);
      setWakeLock(true);
    } finally { L.starting = null; renderListen(); renderEmpty(); }
  })();
}
function stopListening() {
  L.mic?.stop(); L.mic = null; L.rx = null; setWakeLock(false);
  renderListen(); renderEmpty();
}
function onBlock(chs) {
  if (!L.rx) return;
  if (L.chans.length !== chs.length) { L.chans = chs.map(() => ({ spec: new Spectrum(), rows: [], score: 0 })); L.ch = Math.min(L.ch, chs.length - 1); }
  const t = performance.now(), binHz = L.fs / 2048;
  chs.forEach((x, c) => {
    const ch = L.chans[c];
    ch.spec.push(x, db => {
      if (c === L.ch) {
        const k0 = Math.floor(17000 / binHz);
        L.sense.push(db.subarray(k0, Math.min(db.length, Math.ceil(24000 / binHz))), k0 * binHz, binHz);
      }
      ch.rows.push({ t, db: bandDb(db, binHz) });
      while (ch.rows[0].t < t - 8000) ch.rows.shift();
    });
  });
  try { L.rx.push(chs[L.ch]); } catch (e) { log(e); }
}
// Phones and laptops often have two microphones and one may hear these sounds much better: whenever
// someone else is sending, compare the channels and decode the one that hears it best.
function pickChannel() {
  const t = performance.now();
  if (L.chans.length < 2 || t - 1000 < L.selfUntil) return;
  const lifts = L.chans.map(c => rise(c.rows, t - 1000, t) ?? 0);
  if (Math.max(...lifts) < QUIET_DB) return;
  L.chans.forEach((c, i) => { c.score = 0.7 * c.score + 0.3 * lifts[i]; });
  const best = L.chans.reduce((b, c, i, a) => (c.score > a[b].score ? i : b), L.ch);
  if (L.chans[best].score > L.chans[L.ch].score + 3) { L.ch = best; L.sense.reset(); log('microphone channel', best); }
}

function renderListen() {
  const b = $('listen'), on = !!L.mic, hearing = on && performance.now() - L.hearT < 1500;
  b.classList.toggle('on', on); b.classList.toggle('hearing', hearing);
  $('listenText').textContent = L.starting ? 'Starting…' : !on ? 'Tap to listen' : hearing ? 'Hearing something' : 'Listening';
  b.setAttribute('aria-label', on ? 'Listening. Tap to stop.' : 'Not listening. Tap to start.');
}
$('listen').onclick = () => { if (L.mic) stopListening(); else startListening().catch(micFailed); };
function micFailed(e) {
  log(e);
  const denied = /denied|permission|notallowed/i.test(e.name + e.message);
  toast(e.userText || (denied ? 'Allow the microphone so Chirp It can hear what people send.' : 'Couldn’t start the microphone.'));
}

// ---------------------------------------------------------------- incoming
function onProgress(p) {
  incoming.set(p.key, { src: p.src, rank: p.rank, K: p.K, t: Date.now() });
  renderIncoming();
}
async function onItem(item, info) {
  incoming.delete(info.key);
  if (item.sender) { cfg.names = { ...cfg.names, [info.src]: item.sender }; save(); }
  renderIncoming();
  const now = Date.now(), rec = { ...item, id: 'r' + now + '-' + info.key, t: now, mine: false, secs: (now - info.first) / 1000 };
  planner.got(info.key, { ...info, label: describe(item) }, performance.now());
  await dbPut(rec);
  addItem(rec, true);
  navigator.vibrate?.(40);
  toast(item.sender ? `New from ${item.sender}` : 'Something new arrived');
}
const describe = it => `${it.sender ? it.sender + '’s' : 'a'} ${it.type === 'file' ? (IMAGES.includes(it.mime) ? 'photo' : 'file') : it.type === 'link' ? 'link' : 'message'}`;

function pieces(have, total, current = -1) {
  if (total > 60) {
    const bar = h('div', 'bar'), s = h('span'); s.style.width = `${(100 * have / total).toFixed(1)}%`; bar.append(s);
    return bar;
  }
  const row = h('div', 'pieces' + (total <= 12 ? ' big' : ''));
  row.setAttribute('aria-hidden', 'true');
  for (let i = 0; i < total; i++) row.append(h('i', i === current ? 'now' : i < have ? 'on' : ''));
  return row;
}
function renderIncoming() {
  const box = $('incoming'), now = Date.now();
  box.replaceChildren();
  for (const [key, p] of incoming) {
    if (now - p.t > 10 * 60e3) { incoming.delete(key); continue; }
    const stalled = now - p.t > 45e3, name = cfg.names?.[p.src];
    const el = h('div', 'arrival' + (stalled ? ' stalled' : '')), line = h('p');
    if (name) line.append(h('b', null, name), ' is sending something'); else line.append('Something is arriving');
    el.append(line, pieces(p.rank, p.K),
      h('p', 'sub', stalled ? 'Some pieces are missing. It will arrive if they send it again.' : `${p.rank} of ${p.K} piece${p.K > 1 ? 's' : ''}`));
    box.append(el);
  }
  renderEmpty();
}
setInterval(() => { if (incoming.size) renderIncoming(); renderListen(); pickChannel(); }, 1000);

// ---------------------------------------------------------------- feed
function linkify(text) {
  const frag = document.createDocumentFragment(), re = /(https?:\/\/[^\s<>"]+|www\.[^\s<>"]+\.[a-z]{2,}[^\s<>"]*)/gi;
  let last = 0, m;
  while ((m = re.exec(text))) {
    let raw = m[0]; const trail = raw.match(/[.,;:!?)\]]+$/); if (trail) raw = raw.slice(0, -trail[0].length);
    const url = P.asLink(raw);
    if (!url) continue;
    frag.append(text.slice(last, m.index));
    const a = h('a', null, raw); a.href = url; a.target = '_blank'; a.rel = 'noopener noreferrer';
    frag.append(a); last = m.index + raw.length; re.lastIndex = last;
  }
  frag.append(text.slice(last));
  return frag;
}
function addItem(it, top) {
  const el = h('article', 'item'), meta = h('div', 'meta');
  meta.append(h('span', 'from' + (it.mine ? ' mine' : ''), it.mine ? 'You' : it.sender || 'Someone nearby'), h('span', null, clock(it.t)));
  el.append(meta);
  if (it.type === 'text') {
    const p = h('p', 'text'); p.append(linkify(it.text)); el.append(p);
  } else if (it.type === 'link') {
    const u = new URL(it.text);
    el.append(h('p', 'link-host', u.hostname.replace(/^www\./, '')), h('p', 'link-url', it.text));
    if (u.protocol === 'http:') el.append(h('p', 'warn', 'Not a secure link. Don’t type passwords on it.'));
    const open = h('a', 'primary', 'Open'); open.href = it.text; open.target = '_blank'; open.rel = 'noopener noreferrer';
    const actions = h('div', 'actions'); actions.append(open); el.append(actions);
  } else {
    if (IMAGES.includes(it.mime)) {
      const img = h('img', 'thumb'); img.alt = it.name; img.src = URL.createObjectURL(new Blob([it.bytes], { type: it.mime }));
      el.append(img);
    } else {
      const row = h('div', 'filerow'), info = h('div');
      info.append(h('div', 'filename', it.name), h('div', 'filesize', kb(it.bytes.length)));
      row.append(h('div', 'fileicon', (it.name.match(/\.([a-z0-9]{1,4})$/i)?.[1] || 'file').toUpperCase()), info);
      el.append(row);
    }
    const actions = h('div', 'actions');
    actions.append(btn(it.mine ? 'ghost' : 'primary', 'Save', () => download(it.bytes, it.name)));
    el.append(actions);
  }
  $('items')[top ? 'prepend' : 'append'](el);
  renderEmpty();
}
function renderEmpty() {
  const e = $('empty'), any = $('items').children.length || incoming.size;
  e.classList.toggle('hidden', !!any);
  if (any) return;
  e.replaceChildren(L.mic || L.starting ? 'Nothing here yet. Messages from people nearby will show up here.' : 'Chirp It isn’t listening, so you won’t get messages. ');
  if (!L.mic && !L.starting) {
    const a = h('a', null, 'Start listening'); a.href = '#';
    a.onclick = ev => { ev.preventDefault(); startListening().catch(micFailed); };
    e.append(a);
  }
}

// ---------------------------------------------------------------- composer
const comp = { file: null, variants: [], pick: 0 };
const msg = $('msg');
function grow() {
  msg.style.height = 'auto';
  const max = innerHeight * 0.4;
  msg.style.height = Math.min(msg.scrollHeight + 4, max) + 'px';
  msg.style.overflowY = msg.scrollHeight + 4 > max ? 'auto' : 'hidden';
}
msg.addEventListener('input', () => { grow(); updateEstimate(); });
msg.addEventListener('keydown', ev => { if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) { ev.preventDefault(); $('composer').requestSubmit(); } });

function currentItem() {
  if (comp.file) { const v = comp.variants[comp.pick]; return v?.ok ? { type: 'file', name: v.name, mime: v.mime, bytes: v.bytes } : null; }
  const t = msg.value.trim();
  if (!t) return null;
  const link = P.asLink(t);
  return link ? { type: 'link', text: link } : { type: 'text', text: t };
}
let estSeq = 0;
async function updateEstimate() {
  const seq = ++estSeq, est = $('estimate'), item = currentItem();
  $('sendBtn').disabled = !item || !!job;
  est.classList.remove('bad');
  est.textContent = '';
  if (!item) return;
  try {
    const obj = await P.buildObject(item, cfg.name);
    if (seq === estSeq) est.textContent = `Takes about ${dur(P.airSeconds(obj.length, P.SPEEDS[cfg.speed]).seconds)}`;
  } catch {
    if (seq !== estSeq) return;
    est.textContent = 'Too long to send. Try something shorter.'; est.classList.add('bad'); $('sendBtn').disabled = true;
  }
}

// Photos are made smaller right on the phone: every KB saved is about half a minute less of sound.
const SIZES = [{ label: 'Tiny', px: 160, q: 0.5 }, { label: 'Small', px: 256, q: 0.6 }, { label: 'Medium', px: 512, q: 0.6 }];
async function shrink(file, { label, px, q }) {
  const bmp = await createImageBitmap(file);
  const sc = Math.min(1, px / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * sc)), hh = Math.max(1, Math.round(bmp.height * sc));
  const cv = document.createElement('canvas'); cv.width = w; cv.height = hh;
  const g = cv.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, w, hh); g.drawImage(bmp, 0, 0, w, hh); bmp.close?.();
  let blob = await new Promise(r => cv.toBlob(r, 'image/webp', q));
  if (!blob || blob.type !== 'image/webp') blob = await new Promise(r => cv.toBlob(r, 'image/jpeg', q));
  const ext = blob.type === 'image/webp' ? 'webp' : 'jpg';
  return { label, name: file.name.replace(/\.[^.]+$/, '') + '.' + ext, mime: blob.type, bytes: new Uint8Array(await blob.arrayBuffer()) };
}
$('fileIn').addEventListener('change', async () => {
  const file = $('fileIn').files[0];
  $('fileIn').value = '';
  if (!file) return;
  try { await attach(file); } catch (e) { fail(e, 'Couldn’t open that file.'); clearAttachment(); }
});
async function attach(file) {
  if (file.size > READ_LIMIT && !IMAGES.includes(file.type)) throw userError('That file is too big. Chirp It can send small files, up to about 30 KB.');
  comp.file = file; comp.variants = []; comp.pick = 0;
  if (IMAGES.includes(file.type) && file.type !== 'image/gif' && file.size > SHRINK_OVER) {
    for (const s of SIZES) { try { comp.variants.push(await shrink(file, s)); } catch (e) { log(e); } }
  }
  comp.variants.push({ label: 'Original', name: file.name, mime: file.type || 'application/octet-stream', bytes: new Uint8Array(await file.arrayBuffer()) });
  for (const v of comp.variants) {
    try { v.secs = P.airSeconds((await P.buildObject({ type: 'file', ...v }, cfg.name)).length, P.SPEEDS[cfg.speed]).seconds; v.ok = true; }
    catch { v.ok = false; }
  }
  comp.pick = Math.max(0, comp.variants.findIndex(v => v.ok));
  renderAttachment();
}
function clearAttachment() { comp.file = null; comp.variants = []; renderAttachment(); }
function renderAttachment() {
  const box = $('attachment');
  msg.disabled = !!comp.file;
  msg.placeholder = comp.file ? 'Sending a file' : 'Message or link';
  box.classList.toggle('hidden', !comp.file);
  if (!comp.file) { box.replaceChildren(); updateEstimate(); return; }
  const v = comp.variants[comp.pick], any = comp.variants.some(x => x.ok);
  const info = h('div', 'grow');
  info.append(h('div', 'filename', comp.file.name), h('div', 'filesize', any ? kb(v.bytes.length) : 'Too big to send. Chirp It can send small files, up to about 30 KB.'));
  if (comp.variants.length > 1) {
    const sizes = h('div', 'sizes');
    comp.variants.forEach((x, i) => {
      const b = btn(null, `${x.label} · ${x.ok ? dur(x.secs) : 'too big'}`, () => { comp.pick = i; renderAttachment(); });
      b.disabled = !x.ok; b.setAttribute('aria-pressed', String(i === comp.pick));
      sizes.append(b);
    });
    info.append(sizes);
  }
  const kids = [];
  if (IMAGES.includes(v.mime)) { const img = h('img'); img.alt = ''; img.src = URL.createObjectURL(new Blob([v.bytes], { type: v.mime })); kids.push(img); }
  const x = btn('icon-btn', null, clearAttachment); x.setAttribute('aria-label', 'Remove'); x.innerHTML = '<svg><use href="#i-x"/></svg>';
  box.replaceChildren(...kids, info, x);
  updateEstimate();
  if (!any) $('sendBtn').disabled = true;
}

// ---------------------------------------------------------------- sending
let job = null;
$('composer').addEventListener('submit', ev => { ev.preventDefault(); send().catch(e => { fail(e, 'Couldn’t send.'); finishJob(); }); });

async function send() {
  const item = currentItem();
  if (!item || job) return;
  await resume();
  if (!L.mic) await startListening().catch(micFailed);
  const tx = new P.ItemSender(await P.buildObject(item, cfg.name), { speed: P.SPEEDS[cfg.speed], src: cfg.nodeId });
  const label = item.type === 'file' ? item.name : item.type === 'link' ? new URL(item.text).hostname.replace(/^www\./, '') : item.text.length > 40 ? item.text.slice(0, 40) + '…' : item.text;
  job = { tx, label, planned: tx.total, sent: 0, burstT: 0, lastEnd: 0 };
  const rec = { ...item, sender: cfg.name, id: 's' + Date.now(), t: Date.now(), mine: true };
  addItem(rec, true); dbPut(rec);
  msg.value = ''; grow(); clearAttachment();
  $('composer').classList.add('hidden');
  await sendLoop();
}

/** Waits for a quiet moment; every phone gets the same random wait, so turns come round fairly. */
async function waitTurn({ cw = TURN_CW, cancelled, onBusy }) {
  while (performance.now() - L.since < 1500) await sleep(100);
  for (;;) {
    const r = await lbtWait({ isBusy: airBusy, sleep, now: () => performance.now(), cw0: cw, cwMax: 16, timeoutMs: 15000, cancelled, onBusy });
    if (r.ok) return true;
    if (cancelled()) return false;
  }
}

async function playFrame(tx) {
  const fs = audioCtx().sampleRate, s = tx.frame(fs, AMP);
  const hd = await play(s);
  const t0 = performance.now() + Math.max(0, hd.startTime - audioCtx().currentTime) * 1000;
  L.selfUntil = t0 + (s.length / fs + 0.5) * 1000;
  await hd.ended;
  return t0;
}

// The phone hears its own sound. Once it has, hearing nothing means the volume went down. Devices that
// cancel their own sound never hear themselves and are never warned.
async function volumeLow(t0) {
  const ch = L.chans[L.ch];
  if (!ch) return false;
  await sleep(300);
  const r = rise(ch.rows, t0 + 150, performance.now());
  if (r == null) return false;
  if (r >= HEARD_DB && !cfg.hearsSelf) { cfg.hearsSelf = true; save(); }
  return !!cfg.hearsSelf && r < QUIET_DB;
}

async function sendLoop() {
  const j = job, { tx } = j;
  stopRelay();
  Object.assign(j, { live: true, cancelled: false, until: performance.now() + REPEAT_MS });
  renderSending();
  try {
    while (!j.cancelled && (!tx.done || j.forever || performance.now() < j.until)) {
      if (tx.done) { tx.more(); j.repeating = true; }
      // after winning a turn, a few frames go back to back; while repeating, every frame takes a turn
      const now = performance.now(), burst = !j.repeating && now - j.burstT < BURST_MS && now - j.lastEnd < 1000;
      if (L.mic && !burst) {
        j.waiting = true; renderSending();
        const ok = await waitTurn({ cancelled: () => j.cancelled, onBusy: () => { if (!j.busy) { j.busy = true; renderSending(); } } });
        j.waiting = j.busy = false;
        if (!ok) break;
        j.burstT = performance.now();
      }
      renderSending(j.sent);
      const t0 = await playFrame(tx);
      j.sent++; j.lastEnd = performance.now();
      if (j.sent % 4 === 2) j.quiet = await volumeLow(t0);
      renderSending();
      await sleep((P.GAP_S + (j.repeating ? 0.6 + Math.random() * 1.2 : 0)) * 1000);
    }
  } catch (e) { fail(e, 'Couldn’t send.'); }
  j.live = false;
  renderSending();
}

function renderSending(current = -1) {
  const box = $('sending'), j = job;
  box.classList.toggle('hidden', !j);
  if (!j) return;
  box.className = 'sending' + (j.live ? ' live' : ' done');
  const state = !j.live ? (j.cancelled ? 'Stopped.' : 'Sent.')
    : j.quiet ? 'Turn your volume up so people nearby can hear you.'
    : j.busy ? 'Someone else is sending. Your turn is next.'
    : j.waiting && !j.sent ? 'Waiting for a quiet moment…'
    : j.repeating ? (j.forever ? 'Sent. Repeating until you stop, for anyone who joins.' : 'Sent. Repeating for a minute for anyone who joins.')
    : 'Sending…';
  // buttons are only rebuilt when they change, so a tap is never lost to a redraw
  const key = `${j.live}${j.forever}`;
  if (j.actionsKey !== key) {
    j.actionsKey = key;
    j.actions = h('div', 'actions');
    if (j.live) {
      j.actions.append(btn('ghost', 'Stop', () => { j.cancelled = true; stopPlayback(); }));
      if (!j.forever) j.actions.append(btn('ghost', 'Keep repeating', () => { j.forever = true; renderSending(); }));
    } else {
      j.actions.append(btn('primary', 'Done', finishJob), btn('ghost', 'Send again', () => {
        j.forever = false; j.repeating = false; j.quiet = false;
        sendLoop().catch(e => fail(e, 'Couldn’t send.'));
      }));
    }
  }
  const head = h('div', 'head'); head.append(h('span', 'what', j.label));
  box.replaceChildren(head, pieces(Math.min(j.sent, j.planned), j.planned, current < j.planned ? current : -1),
    h('p', 'state' + (j.quiet && j.live ? ' warn' : ''), state), j.actions);
}
function finishJob() {
  job = null; renderSending();
  $('composer').classList.remove('hidden'); updateEstimate();
}

// ---------------------------------------------------------------- passing things on
// A phone that received a whole item sends a few fresh pieces of it once the room is quiet, so people too far
// from the sender get it too. RelayPlanner decides when; relays wait twice as long for a turn as normal sends.
const planner = new P.RelayPlanner();
const ownRelay = new Map();
let relayJob = null;
function onHeard(key, hops, esi) {
  const own = ownRelay.get(key);
  if (own && esi >= own[0] && esi <= own[1]) return;
  planner.heard(key, hops, esi, performance.now());
}
setInterval(() => {
  if (!cfg.relay || !L.mic || job || relayJob) return;
  const r = planner.next(performance.now());
  if (r) relayLoop(r).catch(e => { log(e); relayJob = null; renderRelay(); });
}, 500);
async function relayLoop(r) {
  const { info } = r, esi0 = P.relayEsi0();
  const tx = new P.ItemSender(info.obj, { speed: P.SPEEDS[cfg.speed], src: info.src, objId: info.objId, esi0, hops: 1 });
  tx.total = P.relayFrames(tx.K);
  ownRelay.set(r.key, [esi0, esi0 + tx.total + 16]);
  const rj = relayJob = { label: info.label, cancelled: false };
  renderRelay();
  const stop = () => rj.cancelled || (rj.cancelled = !!planner.shouldStop(r, esi0, performance.now()));
  try {
    while (!tx.done && !stop()) {
      if (!(await waitTurn({ cw: 2 * TURN_CW, cancelled: stop })) || stop()) break;
      await playFrame(tx);
      await sleep(P.GAP_S * 1000);
    }
  } catch (e) { log(e); }
  if (relayJob === rj) relayJob = null;
  renderRelay();
}
function stopRelay() {
  if (!relayJob) return;
  relayJob.cancelled = true; stopPlayback();
}
function renderRelay() {
  const box = $('relaying');
  box.classList.toggle('hidden', !relayJob);
  if (relayJob) box.replaceChildren(h('p', null, `Passing on ${relayJob.label} to people further away`), btn('ghost small', 'Stop', stopRelay));
}

// ---------------------------------------------------------------- intro
const TOUR = [
  { title: 'An open chat for the room you’re in', text: 'Anything you send reaches every phone nearby with Chirp It open, and anyone nearby can read it. Don’t send anything private.' },
  { title: 'It travels as sound', text: 'Messages, links, photos and small files are sent as sound too high for people to hear. No internet, no Bluetooth, no pairing. Keep your volume up.' },
  { title: 'Phones help each other', text: 'When the room is quiet, your phone passes on what it received, so people further away get it too. You can turn this off in Settings.' },
];
function showTour() {
  const d = $('tour');
  let i = 0;
  const draw = () => {
    const dots = h('div', 'dots');
    for (let k = 0; k <= TOUR.length; k++) dots.append(h('i', k === i ? 'on' : ''));
    const nav = h('div', 'tour-nav');
    if (i > 0) nav.append(btn('ghost', 'Back', () => { i--; draw(); }));
    if (i < TOUR.length) {
      nav.append(btn('primary', 'Next', () => { i++; draw(); }));
      d.replaceChildren(dots, h('h1', null, TOUR[i].title), h('p', null, TOUR[i].text), nav);
      return;
    }
    const field = h('label', 'field', 'Your name');
    const name = h('input'); name.maxLength = 24; name.placeholder = 'e.g. Priya'; name.value = cfg.name;
    field.append(h('span', 'hint', 'People nearby see it next to what you send.'), name);
    nav.append(btn('primary', 'Start', () => {
      cfg.name = name.value.trim(); cfg.toured = true; save();
      $('sName').value = cfg.name;
      d.close();
      startListening().catch(micFailed);
    }));
    d.replaceChildren(dots, h('h1', null, 'What should people call you?'), field, nav,
      h('p', 'fine', 'Chirp It only uses the microphone to pick up its own sounds. Nothing is recorded or uploaded.'));
  };
  draw();
  if (!d.open) d.showModal();
}
$('tour').addEventListener('cancel', ev => { if (!cfg.toured) ev.preventDefault(); });

// ---------------------------------------------------------------- settings
function renderSettings() {
  $('sName').value = cfg.name;
  for (const r of document.querySelectorAll('input[name=speed]')) r.checked = r.value === cfg.speed;
  $('sRelay').checked = cfg.relay;
}
$('openSettings').onclick = () => { renderSettings(); $('settings').showModal(); };
$('sName').addEventListener('input', () => { cfg.name = $('sName').value.trim(); save(); });
for (const r of document.querySelectorAll('input[name=speed]')) r.addEventListener('change', () => { cfg.speed = r.value; save(); if (comp.file) attach(comp.file); else updateEstimate(); });
$('sRelay').addEventListener('change', () => { cfg.relay = $('sRelay').checked; save(); if (!cfg.relay) stopRelay(); });
$('sTour').onclick = () => { $('settings').close(); showTour(); };
$('sClear').onclick = async () => {
  if (!confirm('Remove all messages from this phone?')) return;
  await dbClear(); $('items').replaceChildren(); renderEmpty(); toast('Cleared');
};
for (const b of document.querySelectorAll('[data-close]')) b.onclick = () => b.closest('dialog').close();

// ---------------------------------------------------------------- install
const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIos = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
let installEvt = null;
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(log);
addEventListener('beforeinstallprompt', ev => { ev.preventDefault(); installEvt = ev; renderInstall(); });
addEventListener('appinstalled', () => { installEvt = null; toast('Installed. Chirp It now works without internet.'); renderInstall(); });
async function install() {
  if (!installEvt) return;
  installEvt.prompt();
  await installEvt.userChoice.catch(() => null);
  installEvt = null; renderInstall();
}
function renderInstall() {
  const how = standalone() ? 'installed' : installEvt ? 'prompt' : isIos() ? 'ios' : 'menu';
  $('sInstall').textContent = {
    installed: 'Installed. Works without internet.',
    prompt: 'Add Chirp It to your home screen to use it without internet.',
    ios: 'To use it without internet: tap Share in Safari, then Add to Home Screen.',
    menu: 'To use it without internet: open the browser menu and choose Install app or Add to Home screen.',
  }[how];
  $('sInstallBtn').classList.toggle('hidden', how !== 'prompt');
  const note = $('installNote'), show = (how === 'prompt' || how === 'ios') && !cfg.installHidden;
  note.classList.toggle('hidden', !show);
  if (!show) return;
  const kids = [h('p', null, how === 'ios' ? 'Use Chirp It without internet: tap Share, then Add to Home Screen.' : 'Install Chirp It to use it without internet.')];
  if (how === 'prompt') kids.push(btn('primary', 'Install', install));
  const x = btn('icon-btn', null, () => { cfg.installHidden = true; save(); renderInstall(); });
  x.setAttribute('aria-label', 'Hide'); x.innerHTML = '<svg><use href="#i-x"/></svg>';
  note.replaceChildren(...kids, x);
}
$('sInstallBtn').onclick = install;

// ---------------------------------------------------------------- start
(async () => {
  ((await dbAll()) || []).sort((a, b) => b.t - a.t).forEach(it => addItem(it, false));
  renderListen(); renderEmpty(); updateEstimate(); renderInstall();
  if (!cfg.toured) return showTour();
  // the microphone may start without a prompt, but audio needs a first tap
  try {
    const p = await navigator.permissions?.query({ name: 'microphone' });
    if (p?.state === 'granted') document.addEventListener('pointerdown', ev => { if (!L.mic && !ev.target.closest('#listen')) startListening().catch(micFailed); }, { once: true });
  } catch { /* not supported */ }
})();
