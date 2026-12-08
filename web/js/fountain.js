// Fountain code for one-to-many delivery without acknowledgements.
// An object is split into K pieces; every frame carries either a piece or a random GF(256) mix of all of
// them, and any ~K frames rebuild the object, whichever ones were lost. A SHA-256 tag rejects bad results.
//
// Object:  [kind][content][first 16 bytes of SHA-256(kind + content)]
// Payload: [0xF1][objId 4][objLen 2][T 1][esi 2][symbol T]

import { mulberry32 } from './fec.js';

const MAGIC = 0xf1, HASH_BYTES = 16, T_MAX = 128;
export const FH = 10, MAX_OBJECT = 32 * 1024;
export const KIND = { text: 1, url: 2, file: 5 };

const EXP = new Uint8Array(512), LOG = new Uint8Array(256);
{ let x = 1; for (let i = 0; i < 255; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 256) x ^= 0x11d; } for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255]; }
const MUL = new Uint8Array(65536);
for (let a = 1; a < 256; a++) for (let b = 1; b < 256; b++) MUL[(a << 8) | b] = EXP[LOG[a] + LOG[b]];
const INV = new Uint8Array(256);
for (let a = 1; a < 256; a++) INV[a] = EXP[255 - LOG[a]];

function axpy(dst, src, c) {
  if (!c) return;
  const o = c << 8;
  for (let i = 0; i < dst.length; i++) dst[i] ^= MUL[o | src[i]];
}
function scale(v, c) { const o = c << 8; for (let i = 0; i < v.length; i++) v[i] = MUL[o | v[i]]; }

const KS = Uint32Array.from([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2]);
function sha256(msg) {
  const L = msg.length, nBlk = (L + 9 + 63) >> 6, buf = new Uint8Array(nBlk * 64);
  buf.set(msg); buf[L] = 0x80;
  const bits = L * 8, dv = new DataView(buf.buffer);
  dv.setUint32(buf.length - 4, bits >>> 0); dv.setUint32(buf.length - 8, Math.floor(bits / 2 ** 32));
  const H = Uint32Array.from([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const W = new Uint32Array(64), rot = (x, n) => (x >>> n) | (x << (32 - n));
  for (let b = 0; b < nBlk; b++) {
    for (let i = 0; i < 16; i++) W[i] = dv.getUint32(b * 64 + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rot(W[i - 15], 7) ^ rot(W[i - 15], 18) ^ (W[i - 15] >>> 3), s1 = rot(W[i - 2], 17) ^ rot(W[i - 2], 19) ^ (W[i - 2] >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) | 0;
    }
    let [a, bb, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const t1 = (h + (rot(e, 6) ^ rot(e, 11) ^ rot(e, 25)) + ((e & f) ^ (~e & g)) + KS[i] + W[i]) | 0;
      const t2 = ((rot(a, 2) ^ rot(a, 13) ^ rot(a, 22)) + ((a & bb) ^ (a & c) ^ (bb & c))) | 0;
      h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = bb; bb = a; a = (t1 + t2) | 0;
    }
    H[0] += a; H[1] += bb; H[2] += c; H[3] += d; H[4] += e; H[5] += f; H[6] += g; H[7] += h;
  }
  const out = new Uint8Array(32), ov = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) ov.setUint32(i * 4, H[i]);
  return out;
}

export function packObject(kind, content) {
  const body = new Uint8Array(1 + content.length);
  body[0] = kind; body.set(content, 1);
  if (body.length + HASH_BYTES > MAX_OBJECT) throw new Error('too big');
  const out = new Uint8Array(body.length + HASH_BYTES);
  out.set(body); out.set(sha256(body).subarray(0, HASH_BYTES), body.length);
  return out;
}

export function unpackObject(obj) {
  if (obj.length < 1 + HASH_BYTES) return null;
  const body = obj.subarray(0, obj.length - HASH_BYTES), h = sha256(body);
  for (let i = 0; i < HASH_BYTES; i++) if (h[i] !== obj[body.length + i]) return null;
  return { kind: body[0], content: body.slice(1) };
}

function coefficients(objId, esi, K) {
  const c = new Uint8Array(K);
  if (esi < K) { c[esi] = 1; return c; }
  const r = mulberry32((Math.imul(objId ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(esi + 1, 0xc2b2ae35)) | 0);
  for (let j = 0; j < K; j++) c[j] = 1 + Math.floor(r() * 255);
  return c;
}

export const symbolSize = objLen => Math.min(T_MAX, objLen);

export class FountainEncoder {
  constructor(obj, objId) {
    this.objId = objId >>> 0; this.objLen = obj.length;
    this.T = symbolSize(obj.length); this.K = Math.ceil(obj.length / this.T);
    this.src = [];
    for (let k = 0; k < this.K; k++) { const s = new Uint8Array(this.T); s.set(obj.subarray(k * this.T, (k + 1) * this.T)); this.src.push(s); }
  }
  symbol(esi) {
    if (esi < this.K) return this.src[esi];
    const c = coefficients(this.objId, esi, this.K), out = new Uint8Array(this.T);
    for (let j = 0; j < this.K; j++) axpy(out, this.src[j], c[j]);
    return out;
  }
  payload(esi) {
    const p = new Uint8Array(FH + this.T);
    p[0] = MAGIC; p[1] = this.objId >>> 24; p[2] = (this.objId >>> 16) & 255; p[3] = (this.objId >>> 8) & 255; p[4] = this.objId & 255;
    p[5] = this.objLen >> 8; p[6] = this.objLen & 255; p[7] = this.T; p[8] = esi >> 8; p[9] = esi & 255;
    p.set(this.symbol(esi), FH);
    return p;
  }
}

export function parsePayload(p) {
  if (p.length < FH + 1 || p[0] !== MAGIC) return null;
  const objId = ((p[1] << 24) | (p[2] << 16) | (p[3] << 8) | p[4]) >>> 0, objLen = (p[5] << 8) | p[6], T = p[7], esi = (p[8] << 8) | p[9];
  if (!T || p.length !== FH + T || !objLen || objLen > MAX_OBJECT || T !== symbolSize(objLen)) return null;
  return { objId, objLen, T, esi, data: p.subarray(FH) };
}

// Incremental Gaussian elimination, complete at rank K.
class FountainDecoder {
  constructor(objId, objLen, T) {
    Object.assign(this, { objId, objLen, T });
    this.K = Math.ceil(objLen / T);
    this.rows = new Array(this.K).fill(null); this.rank = 0; this.seen = new Set(); this.received = 0; this.result = null;
  }
  add(esi, data) {
    if (this.result || this.seen.has(esi)) return 'dup';
    this.seen.add(esi); this.received++;
    const K = this.K, coef = coefficients(this.objId, esi, K), d = Uint8Array.from(data);
    for (let p = 0; p < K; p++) {
      const c = coef[p];
      if (c && this.rows[p]) { axpy(coef, this.rows[p].coef, c); axpy(d, this.rows[p].data, c); }
    }
    let q = -1; for (let p = 0; p < K; p++) if (coef[p]) { q = p; break; }
    if (q < 0) return 'useless';
    const iv = INV[coef[q]]; scale(coef, iv); scale(d, iv);
    this.rows[q] = { coef, data: d }; this.rank++;
    if (this.rank < K) return 'progress';
    for (let p = K - 1; p >= 0; p--) {
      const r = this.rows[p];
      for (let j = p + 1; j < K; j++) if (r.coef[j]) { axpy(r.data, this.rows[j].data, r.coef[j]); r.coef[j] = 0; }
    }
    const obj = new Uint8Array(this.objLen);
    for (let p = 0; p < K; p++) obj.set(this.rows[p].data.subarray(0, Math.min(this.T, this.objLen - p * this.T)), p * this.T);
    const u = unpackObject(obj);
    if (!u) { this.rows.fill(null); this.rank = 0; this.seen.clear(); return 'corrupt'; }
    this.result = u;
    return 'complete';
  }
}

/** Routes frame payloads, keyed by sender and object id, to decoders. */
export class FountainRx {
  constructor({ onObject = () => {}, onProgress = () => {}, keep = 64 } = {}) {
    Object.assign(this, { onObject, onProgress, keep });
    this.decs = new Map(); this.done = new Map();
  }
  push(payload, src, t) {
    const f = parsePayload(payload);
    if (!f) return;
    const key = src + ':' + f.objId;
    if (this.done.has(key)) return;
    let d = this.decs.get(key);
    if (!d || d.objLen !== f.objLen || d.T !== f.T) { d = new FountainDecoder(f.objId, f.objLen, f.T); d.first = t; this.decs.set(key, d); }
    const st = d.add(f.esi, f.data);
    this.onProgress({ key, src, rank: d.rank, K: d.K, status: st });
    if (st === 'complete') {
      this.decs.delete(key); this.done.set(key, t);
      if (this.done.size > 500) this.done.delete(this.done.keys().next().value);
      this.onObject({ key, src, objId: f.objId, ...d.result, received: d.received, K: d.K, first: d.first });
    }
    if (this.decs.size > this.keep) this.decs.delete(this.decs.keys().next().value);
  }
}

function logBinomTail(N, s, k) {
  let term = N * Math.log(1 - s), acc = -Infinity;
  const lse = (a, b) => (a === -Infinity ? b : b === -Infinity ? a : Math.max(a, b) + Math.log1p(Math.exp(-Math.abs(a - b))));
  for (let i = 0; i < k && i <= N; i++) {
    acc = lse(acc, term);
    term += Math.log((N - i) / (i + 1)) + Math.log(s / (1 - s));
  }
  return acc;
}

/** Frames to send so that a listener losing pLoss of them misses the object with probability <= target. */
export function planSymbols(K, { pLoss = 0.2, target = 0.02, max = 10000 } = {}) {
  const need = K === 1 ? 1 : K + 1;
  for (let N = need; N < max; N++) if (logBinomTail(N, 1 - pLoss, need) <= Math.log(target)) return N;
  return max;
}
