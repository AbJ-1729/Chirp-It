// Error correction: convolutional code K=7 (171/133) with puncturing and soft Viterbi decoding,
// CRC-8 / CRC-32, whitening and a pseudo-random interleaver.

export function mulberry32(a) {
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const G0 = 0o171, G1 = 0o133, NSTATE = 64, TAIL = 6;
const parity = v => { v ^= v >> 4; v ^= v >> 2; v ^= v >> 1; return v & 1; };
const OUT = new Uint8Array(NSTATE * 2);
for (let s = 0; s < NSTATE; s++) for (let b = 0; b < 2; b++) {
  const reg = (s << 1) | b;
  OUT[(s << 1) | b] = (parity(reg & G0) << 1) | parity(reg & G1);
}

const PUNCTURE = { '1/2': [1, 1], '2/3': [1, 1, 1, 0], '3/4': [1, 1, 1, 0, 0, 1] };
export const RATES = ['1/2', '2/3', '3/4'];

export function codedLength(nInfo, rate) {
  const p = PUNCTURE[rate], full = 2 * (nInfo + TAIL);
  let keep = 0; for (const v of p) keep += v;
  return Math.floor(full / p.length) * keep + p.slice(0, full % p.length).reduce((a, b) => a + b, 0);
}

export function convEncode(bits, rate = '1/2') {
  const p = PUNCTURE[rate], out = [];
  let s = 0, i = 0;
  for (let t = 0; t < bits.length + TAIL; t++) {
    const b = t < bits.length ? bits[t] & 1 : 0;
    const o = OUT[(s << 1) | b];
    if (p[i++ % p.length]) out.push(o >> 1);
    if (p[i++ % p.length]) out.push(o & 1);
    s = ((s << 1) | b) & (NSTATE - 1);
  }
  return Uint8Array.from(out);
}

/** soft[i] > 0 means coded bit i is probably 0; 0 means erased. Returns nInfo decoded bits. */
export function viterbi(soft, nInfo, rate = '1/2') {
  const p = PUNCTURE[rate], n = nInfo + TAIL;
  const s0 = new Float64Array(n), s1 = new Float64Array(n);
  let j = 0, i = 0;
  for (let t = 0; t < n; t++) {
    s0[t] = p[i++ % p.length] ? soft[j++] ?? 0 : 0;
    s1[t] = p[i++ % p.length] ? soft[j++] ?? 0 : 0;
  }
  let pm = new Float64Array(NSTATE).fill(-1e300), nm = new Float64Array(NSTATE);
  pm[0] = 0;
  const dec = new Uint8Array(n * NSTATE);
  for (let t = 0; t < n; t++) {
    const a = s0[t], b = s1[t];
    const bm = [a + b, a - b, -a + b, -a - b];
    nm.fill(-1e300);
    const base = t * NSTATE;
    for (let ns = 0; ns < NSTATE; ns++) {
      const inb = ns & 1, sA = ns >> 1, sB = sA | 32;
      const mA = pm[sA] + bm[OUT[(sA << 1) | inb]];
      const mB = pm[sB] + bm[OUT[(sB << 1) | inb]];
      if (mB > mA) { nm[ns] = mB; dec[base + ns] = 1; } else nm[ns] = mA;
    }
    const tmp = pm; pm = nm; nm = tmp;
  }
  const bits = new Uint8Array(n);
  let st = 0;
  for (let t = n - 1; t >= 0; t--) {
    bits[t] = st & 1;
    st = (st >> 1) | (dec[t * NSTATE + st] << 5);
  }
  return { bits: bits.slice(0, nInfo) };
}

export function crc8(bytes) {
  let c = 0;
  for (const b of bytes) { c ^= b; for (let i = 0; i < 8; i++) c = c & 0x80 ? ((c << 1) ^ 0x07) & 0xff : (c << 1) & 0xff; }
  return c;
}

const CRC32_T = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
export function crc32(bytes) {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC32_T[(c ^ b) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function bytesToBits(bytes) {
  const out = new Uint8Array(bytes.length * 8);
  for (let i = 0; i < bytes.length; i++) for (let j = 0; j < 8; j++) out[i * 8 + j] = (bytes[i] >> (7 - j)) & 1;
  return out;
}
export function bitsToBytes(bits) {
  const out = new Uint8Array(bits.length >> 3);
  for (let i = 0; i < out.length; i++) { let v = 0; for (let j = 0; j < 8; j++) v = (v << 1) | bits[i * 8 + j]; out[i] = v; }
  return out;
}

export function whiten(bytes) {
  const r = mulberry32(0x5eed1e55), out = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) out[i] = bytes[i] ^ ((r() * 256) | 0);
  return out;
}

const permCache = new Map();
export function interleaver(L) {
  let p = permCache.get(L);
  if (!p) {
    p = Uint32Array.from({ length: L }, (_, i) => i);
    const r = mulberry32(0x1e7e4 ^ Math.imul(L, 2654435761));
    for (let i = L - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); const t = p[i]; p[i] = p[j]; p[j] = t; }
    permCache.set(L, p);
    if (permCache.size > 64) permCache.delete(permCache.keys().next().value);
  }
  return p;
}
