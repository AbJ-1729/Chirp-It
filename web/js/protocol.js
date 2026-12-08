// Items (text, link, file) <-> fountain objects <-> sound frames, plus when to pass items on.
//
// Item content: [version][flags][sender length][sender][body]; flags bit 0 = body is deflate-compressed.
// File body: [name length][name][mime length][mime][bytes].

import * as O from './ofdm.js';
import * as Fo from './fountain.js';

export const BAND = { lo: 19000, hi: 20000 };
export const SPEEDS = {
  fast: { mod: 'DQPSK', rate: '1/2', cp: 0.01, comb: 1 },
  far: { mod: 'DBPSK', rate: '1/2', cp: 0.01, comb: 3 },
};
export const GAP_S = 0.2;
export const MAX_BYTES = Fo.MAX_OBJECT;
const VER = 1, enc = new TextEncoder(), dec = new TextDecoder();

export const supported = fs => BAND.hi <= fs / 2 - 600;

function clip(s, n) {
  let t = s;
  while (enc.encode(t).length > n) t = t.slice(0, -1);
  return enc.encode(t);
}
async function pipe(bytes, stream) { return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer()); }
const canZip = () => typeof CompressionStream !== 'undefined';

/** The normalized URL if text is a single web link, else null. */
export function asLink(text) {
  const t = text.trim();
  if (!t || /\s/.test(t)) return null;
  const u = /^https?:\/\//i.test(t) ? t : /^www\.[^\s]+\.[a-z]{2,}/i.test(t) ? 'https://' + t : null;
  if (!u) return null;
  try { const p = new URL(u); return p.protocol === 'https:' || p.protocol === 'http:' ? p.href : null; } catch { return null; }
}

/** item = {type: 'text' | 'link' | 'file', text?, name?, mime?, bytes?}. Throws if too big to send. */
export async function buildObject(item, sender = '') {
  let kind, body;
  if (item.type === 'file') {
    const name = clip(item.name || 'file', 100), mime = clip(item.mime || 'application/octet-stream', 60);
    body = new Uint8Array(2 + name.length + mime.length + item.bytes.length);
    body[0] = name.length; body.set(name, 1); body[1 + name.length] = mime.length; body.set(mime, 2 + name.length);
    body.set(item.bytes, 2 + name.length + mime.length);
    kind = Fo.KIND.file;
  } else {
    body = enc.encode(item.text);
    kind = item.type === 'link' ? Fo.KIND.url : Fo.KIND.text;
  }
  let flags = 0;
  if (canZip() && body.length > 24) {
    const z = await pipe(body, new CompressionStream('deflate-raw'));
    if (z.length < body.length - 4) { body = z; flags |= 1; }
  }
  const snd = clip(sender, 24);
  const content = new Uint8Array(3 + snd.length + body.length);
  content.set([VER, flags, snd.length]); content.set(snd, 3); content.set(body, 3 + snd.length);
  return Fo.packObject(kind, content);
}

export async function parseObject({ kind, content }) {
  if (content.length < 3 || content[0] !== VER) return null;
  const flags = content[1], sl = content[2];
  const sender = dec.decode(content.subarray(3, 3 + sl));
  let body = content.subarray(3 + sl);
  if (flags & 1) { try { body = await pipe(body, new DecompressionStream('deflate-raw')); } catch { return null; } }
  if (kind === Fo.KIND.text || kind === Fo.KIND.url) {
    const text = dec.decode(body), link = kind === Fo.KIND.url ? asLink(text) : null;
    return link ? { type: 'link', sender, text: link } : { type: 'text', sender, text };
  }
  if (kind === Fo.KIND.file) {
    const nl = body[0], ml = body[1 + nl];
    return { type: 'file', sender, name: dec.decode(body.subarray(1, 1 + nl)), mime: dec.decode(body.subarray(2 + nl, 2 + nl + ml)), bytes: body.slice(2 + nl + ml) };
  }
  return null;
}

// Nobody acknowledges anything, so a sender plans enough fresh pieces that a listener losing one frame in
// five still misses the item less than 2 % of the time. Every frame is a new piece, useful to every listener.
export const planFrames = K => Fo.planSymbols(K, { pLoss: 0.2, target: 0.02 });
export const moreFrames = K => (K === 1 ? 2 : Math.max(3, Math.ceil(K * 0.3)));
const esiFor = (j, K) => (K === 1 ? 0 : j & 0xffff);

/** Seconds to send an object of objLen bytes once. */
export function airSeconds(objLen, speed) {
  const T = Fo.symbolSize(objLen), K = Math.ceil(objLen / T), N = planFrames(K);
  const frameS = O.ofdmInfo({ band: BAND, ...speed, L: Fo.FH + T, net: true }).seconds;
  return { seconds: N * (frameS + GAP_S), frameS };
}

// A relay re-sends someone else's item under their sender id and object id, with its own range of piece
// numbers (esi0) and hops = 1, so listeners combine both and relayed frames are never relayed again.
export const RELAY_ESI0 = 1024;
export const relayEsi0 = () => RELAY_ESI0 + ((Math.random() * (65536 - 2 * RELAY_ESI0)) | 0);
export const relayFrames = K => (K === 1 ? 2 : Math.ceil(K / 2) + 2);

export class ItemSender {
  constructor(obj, { speed, src, objId = (Math.random() * 2 ** 32) >>> 0, esi0 = 0, hops = 0 }) {
    this.enc = new Fo.FountainEncoder(obj, objId);
    Object.assign(this, { speed, src, objId, esi0, hops, K: this.enc.K, next: 0, total: planFrames(this.enc.K), pid: (Math.random() * 65536) | 0 });
  }
  more() { this.total += moreFrames(this.K); }
  get done() { return this.next >= this.total; }
  /** Samples of the next frame. */
  frame(fs, amp) {
    const payload = this.enc.payload(esiFor(this.esi0 + this.next++, this.K));
    this.pid = (this.pid + 1) & 0xffff;
    return O.synthOfdm({ band: BAND, payload, ...this.speed, fs, amp, net: { src: this.src, pid: this.pid, hops: this.hops } });
  }
}

/**
 * Microphone samples in, items out. Listens for both speeds at once.
 * onProgress({key, src, rank, K}) while an item arrives, onItem(item, info) when it is complete,
 * onSync() / onBusy(seconds) for listen-before-talk, onHeard(key, hops, esi) for relay planning.
 */
export class ShareRx {
  constructor({ fs, self, onItem = () => {}, onProgress = () => {}, onSync = () => {}, onBusy = () => {}, onHeard = () => {} }) {
    this.fr = new Fo.FountainRx({
      onProgress: p => { if (p.status !== 'dup') onProgress(p); },
      onObject: async o => {
        const item = await parseObject(o);
        if (item) onItem(item, { key: o.key, src: o.src, objId: o.objId, obj: Fo.packObject(o.kind, o.content), K: o.K, first: o.first });
      },
    });
    this.decs = [1, 3].map(comb => {
      const d = new O.OfdmRx({ band: BAND, fs, comb, onFrame: f => {
        if (!f.ok || !f.net || f.net.src === self) return;
        const pp = Fo.parsePayload(f.payload);
        if (pp) onHeard(f.net.src + ':' + pp.objId, f.net.hops, pp.esi);
        this.fr.push(f.payload, f.net.src, Date.now());
      } });
      d.onSync = v => { if (v >= 0.5) onSync(); };
      d.onBusy = onBusy;
      return d;
    });
  }
  push(x) { for (const d of this.decs) d.push(x); }
}

/**
 * Decides when this phone passes a received item on. Times in ms.
 *  - only items of at most maxK pieces
 *  - waits until the original sender has been quiet for quietMs plus random jitter (or capMs at most)
 *  - skips the item if another phone was heard relaying it
 *  - if two phones relay at once, the one with the lower piece numbers goes on
 *  - stops when the sender sends it again or anyone sends something new
 */
export class RelayPlanner {
  constructor({ maxK = 40, quietMs = 4000, capMs = 90000, jitterMs = [1500, 4500], keepMs = 180000, rand = Math.random } = {}) {
    Object.assign(this, { maxK, quietMs, capMs, jitterMs, keepMs, rand });
    this.air = new Map();
    this.cands = new Map();
    this.stats = { suppressed: 0, started: 0, yielded: 0 };
  }
  _a(key) {
    let a = this.air.get(key);
    if (!a) {
      this.air.set(key, a = { origT: -Infinity, relayT: -Infinity, relayEsi: -1 });
      if (this.air.size > 300) this.air.delete(this.air.keys().next().value);
    }
    return a;
  }
  heard(key, hops, esi, t) {
    const a = this._a(key);
    if (hops > 0) { a.relayT = t; a.relayEsi = esi; } else { a.origT = t; this.lastOrig = { key, t }; }
  }
  got(key, info, t) {
    if (info.K > this.maxK) return false;
    const [a, b] = this.jitterMs;
    this.cands.set(key, { key, info, gotT: t, jitter: a + (b - a) * this.rand() });
    return true;
  }
  next(t) {
    for (const c of this.cands.values()) {
      const a = this._a(c.key);
      if (t - c.gotT > this.keepMs) { this.cands.delete(c.key); continue; }
      if (a.relayT > c.gotT) { this.cands.delete(c.key); this.stats.suppressed++; continue; }
      const quiet = t - Math.max(a.origT, c.gotT) > this.quietMs + c.jitter;
      const capped = t - c.gotT > this.capMs + c.jitter;
      if (quiet || capped) { this.cands.delete(c.key); this.stats.started++; return { ...c, mode: quiet ? 'quiet' : 'cap', startT: t }; }
    }
    return null;
  }
  shouldStop(r, esi0, t) {
    const a = this._a(r.key);
    if (a.relayT > r.startT && esi0 > a.relayEsi) { this.stats.yielded++; return 'another phone is passing it on'; }
    if (r.mode === 'quiet' && a.origT > r.startT) return 'the sender is sending it again';
    if (this.lastOrig && this.lastOrig.key !== r.key && this.lastOrig.t > r.startT) return 'someone is sending something new';
    return null;
  }
}
