// OFDM modem: differential PSK on carriers 50 Hz apart, convolutional FEC, chirp sync.
// Comb mode spreads each symbol over several slots so long room echoes land on unused carriers.

import { fft } from './dsp.js';
import * as F from './fec.js';

const TU = 0.02, DF = 50;
const CP_CODES = [0.005, 0.0075, 0.01, 0.015];
const CP_H = 0.01;
const TC = 0.12;
const FADE_IN = 0.04, TAIL_S = 0.04, E = 0.001;
const MODS = ['DBPSK', 'DQPSK', 'D8PSK'];
const MAX_PAYLOAD = 255, NET_BYTES = 5, FLAG_NET = 0x40;
const HDR_BITS = 24, HDR_CODED = F.codedLength(HDR_BITS, '1/2');
const WIN_EARLY = 0.25;

function netEncode({ src, pid, ttl = 0, hops = 0 }) {
  return Uint8Array.of((src >> 8) & 255, src & 255, (pid >> 8) & 255, pid & 255, ((Math.min(15, ttl) & 15) << 4) | (Math.min(15, hops) & 15));
}
function netDecode(b) {
  return { src: (b[0] << 8) | b[1], pid: (b[2] << 8) | b[3], ttl: b[4] >> 4, hops: b[4] & 15 };
}

function ofdmPlan({ lo, hi }) {
  const fc = Math.round((lo + hi) / 2 / DF) * DF;
  const freqs = [];
  for (let m = Math.ceil((lo + DF) / DF); m * DF <= hi - DF + 1e-6; m++) freqs.push(m * DF);
  const K = freqs.length, W = hi - lo;
  return { lo, hi, fc, freqs, K, NH: Math.ceil(HDR_CODED / K), chirpLo: lo + 0.05 * W, chirpHi: hi - 0.05 * W };
}

const grayLabel = p => p ^ (p >> 1);
const GRAY_INV = [1, 2, 3].map(m => { const M = 1 << m, inv = new Uint8Array(M); for (let p = 0; p < M; p++) inv[grayLabel(p)] = p; return inv; });

// Known pseudo-random quarter-turn per symbol and carrier, keeps the peak-to-average power low.
function scr(n, k) {
  let h = Math.imul(n + 1, 0x9e3779b1) ^ Math.imul(k + 7, 0x85ebca77);
  h ^= h >>> 15; h = Math.imul(h, 0x2c1b3c6d); h ^= h >>> 12;
  return (h >>> 0) & 3;
}

// Physical symbol layout: two reference symbols, header, data. With comb G > 1 a third reference is sent
// and every symbol is split over G slots, carrier k only in slot k % G.
function physSymbols(plan, cp, Ns, G = 1) {
  const u = [], cps = [], sup = [], grp = [], ns = [];
  let t = TC;
  const add = (c, s, g, n) => { u.push(t + c); cps.push(c); sup.push(s); grp.push(g); ns.push(n); t += c + TU; };
  add(CP_H, 0, -1, 0); add(CP_H, 1, -1, 0);
  let s = 2;
  if (G > 1) { for (let g = 0; g < G; g++) add(CP_H, s, g, 0); s++; }
  for (let i = 0; i < plan.NH; i++, s++) for (let g = 0; g < G; g++) add(CP_H, s, G > 1 ? g : -1, 1 + i);
  for (let j = 0; j < Ns; j++, s++) for (let g = 0; g < G; g++) add(cp, s, G > 1 ? g : -1, 1 + plan.NH + j);
  return { u, cp: cps, sup, grp, n: ns, end: t };
}

export function ofdmInfo({ band, mod = 'DQPSK', rate = '1/2', cp = 0.005, L = 16, net = false, comb = 1 }) {
  const plan = ofdmPlan(band), m = MODS.indexOf(mod) + 1;
  const Nc = F.codedLength((L + (net ? NET_BYTES : 0) + 4) * 8, rate), Ns = Math.ceil(Nc / (plan.K * m));
  const seconds = TC + (2 + (comb > 1 ? comb : 0) + plan.NH * comb) * (CP_H + TU) + Ns * comb * (cp + TU) + TAIL_S;
  return { ...plan, m, Ns, seconds };
}

function headerBytes(L, mod, rate, cp, net) {
  const mi = MODS.indexOf(mod), ri = F.RATES.indexOf(rate), ci = CP_CODES.indexOf(cp);
  if (mi < 0 || ri < 0 || ci < 0) throw new Error('bad OFDM mode');
  const flags = mi | (ri << 2) | (ci << 4) | (net ? FLAG_NET : 0);
  return Uint8Array.of(L, flags, F.crc8([L, flags]));
}

// Frequency-domain band-pass with raised-cosine edges tw Hz wide.
function bandpass(x, fs, lo, hi, tw = 250, padS = 0.02) {
  const pad = Math.round(padS * fs);
  let N2 = 1; while (N2 < x.length + 2 * pad) N2 <<= 1;
  const re = new Float64Array(N2), im = new Float64Array(N2);
  re.set(x, pad);
  fft(re, im);
  for (let k = 0; k <= N2 / 2; k++) {
    const f = k * fs / N2;
    let H = 0;
    if (f >= lo && f <= hi) H = 1;
    else if (f > lo - tw && f < lo) H = 0.5 - 0.5 * Math.cos(Math.PI * (f - (lo - tw)) / tw);
    else if (f > hi && f < hi + tw) H = 0.5 + 0.5 * Math.cos(Math.PI * (f - hi) / tw);
    re[k] *= H; im[k] *= H;
    if (k > 0 && k < N2 / 2) { re[N2 - k] *= H; im[N2 - k] *= H; }
  }
  for (let k = 0; k < N2; k++) im[k] = -im[k];
  fft(re, im);
  const out = new Float32Array(x.length + 2 * pad);
  for (let i = 0; i < out.length; i++) out[i] = re[i] / N2;
  return out;
}

function buildSymbols(plan, payload, mod, rate, cp, net) {
  const L = payload.length, K = plan.K, m = MODS.indexOf(mod) + 1, M = 1 << m;
  const hdr = headerBytes(L, mod, rate, cp, !!net);
  const plain = net ? Uint8Array.from([...netEncode(net), ...payload]) : payload;
  const NB = plain.length;
  const hc = F.convEncode(F.bytesToBits(hdr), '1/2');
  const LH = plan.NH * K, ph = F.interleaver(LH), hbits = new Uint8Array(LH);
  for (let i = 0; i < LH; i++) hbits[ph[i]] = hc[i % hc.length];
  const body = new Uint8Array(NB + 4);
  body.set(F.whiten(plain));
  const c = F.crc32([...hdr.subarray(0, 2), ...plain]);
  body[NB] = c >>> 24; body[NB + 1] = (c >>> 16) & 255; body[NB + 2] = (c >>> 8) & 255; body[NB + 3] = c & 255;
  const coded = F.convEncode(F.bytesToBits(body), rate);
  const B = K * m, Ns = Math.ceil(coded.length / B), LD = Ns * B;
  const pd = F.interleaver(LD), dbits = new Uint8Array(LD), pr = F.mulberry32(1234);
  for (let i = 0; i < LD; i++) dbits[pd[i]] = i < coded.length ? coded[i] : (pr() < 0.5 ? 0 : 1);

  const phi = new Float64Array(K);
  const syms = [];
  const push = n => syms.push(Float64Array.from(phi, (v, k) => v + scr(n, k) * Math.PI / 2));
  push(0); push(0);
  for (let i = 0; i < plan.NH; i++) {
    for (let k = 0; k < K; k++) phi[k] += Math.PI * hbits[i * K + k];
    push(1 + i);
  }
  for (let j = 0; j < Ns; j++) {
    for (let k = 0; k < K; k++) {
      let v = 0; for (let b = 0; b < m; b++) v = (v << 1) | dbits[(j * K + k) * m + b];
      phi[k] += 2 * Math.PI * GRAY_INV[m - 1][v] / M;
    }
    push(1 + plan.NH + j);
  }
  return { syms, Ns };
}

// Up-chirp for normal frames, down-chirp for comb frames.
function chirpShape(plan, G) {
  const cw = plan.chirpHi - plan.chirpLo;
  return G > 1 ? { f0: plan.chirpHi, sw: -cw } : { f0: plan.chirpLo, sw: cw };
}

/** One frame as audio samples, peak amplitude amp, with raised-cosine edges and nothing outside the band. */
export function synthOfdm({ band, payload, mod = 'DQPSK', rate = '1/2', cp = 0.005, fs, amp = 0.2, clip = 2.8, net = null, comb = 1 }) {
  if (payload.length > MAX_PAYLOAD) throw new Error(`payload ${payload.length} > ${MAX_PAYLOAD} bytes`);
  const plan = ofdmPlan(band), K = plan.K, G = comb;
  const { syms: s0, Ns } = buildSymbols(plan, payload, mod, rate, cp, net);
  const syms = G > 1 ? [s0[0], s0[1], s0[0], ...s0.slice(2)] : s0;
  const P = physSymbols(plan, cp, Ns, G);
  const us = P.u, cps = P.cp;
  const N = Math.ceil((us[us.length - 1] + TU + TAIL_S) * fs), x = new Float64Array(N);
  const rc = v => 0.5 - 0.5 * Math.cos(Math.PI * Math.min(1, Math.max(0, v)));

  const Ac = Math.sqrt(K);
  const nC = Math.ceil((TC + E) * fs), { f0, sw } = chirpShape(plan, G);
  for (let n = 0; n < nC && n < N; n++) {
    const t = n / fs;
    const w = rc(t / FADE_IN) * (1 - rc((t - (TC - E)) / (2 * E)));
    x[n] += Ac * w * Math.sin(2 * Math.PI * (f0 * t + 0.5 * sw * t * t / TC));
  }
  const last = us.length - 1;
  for (let s = 0; s <= last; s++) {
    const u = us[s], a = u - cps[s], b = u + TU, th = syms[P.sup[s]], g = P.grp[s], A = g < 0 ? 1 : Math.sqrt(G);
    const tEnd = s === last ? b + TAIL_S : b + E;
    const n0 = Math.max(0, Math.ceil((a - E) * fs)), n1 = Math.min(N - 1, Math.floor(tEnd * fs));
    const len = n1 - n0 + 1;
    if (len <= 0) continue;
    const win = new Float64Array(len);
    for (let i = 0; i < len; i++) {
      const t = (n0 + i) / fs;
      let w = rc((t - (a - E)) / (2 * E));
      if (s === last) { if (t > b) w *= 1 - rc((t - b) / TAIL_S); } else w *= 1 - rc((t - (b - E)) / (2 * E));
      win[i] = w;
    }
    const acc = new Float64Array(len);
    for (let k = 0; k < K; k++) {
      if (g >= 0 && k % G !== g) continue;
      const f = plan.freqs[k], t0 = n0 / fs - u;
      let pr = A * Math.cos(2 * Math.PI * f * t0 + th[k]), pi = A * Math.sin(2 * Math.PI * f * t0 + th[k]);
      const dr = Math.cos(2 * Math.PI * f / fs), di = Math.sin(2 * Math.PI * f / fs);
      for (let i = 0; i < len; i++) {
        acc[i] += pr;
        const r = pr * dr - pi * di; pi = pr * di + pi * dr; pr = r;
      }
    }
    for (let i = 0; i < len; i++) x[n0 + i] += win[i] * acc[i];
  }
  const lim = clip * Math.sqrt(K / 2);
  for (let n = 0; n < N; n++) x[n] = Math.max(-lim, Math.min(lim, x[n]));
  const y = bandpass(x, fs, plan.lo, plan.hi);
  let pk = 0; for (let i = 0; i < y.length; i++) pk = Math.max(pk, Math.abs(y[i]));
  for (let i = 0; i < y.length; i++) y[i] *= amp / pk;
  return y;
}

function chirpTemplate(plan, fs, D, fsb, G = 1) {
  const nT = Math.floor((TC - 0.005) * fsb), re = new Float32Array(nT), im = new Float32Array(nT);
  const { f0, sw } = chirpShape(plan, G);
  for (let j = 0; j < nT; j++) {
    const t = j * D / fs;
    const w = 0.5 - 0.5 * Math.cos(Math.PI * Math.min(1, t / FADE_IN));
    const ph = 2 * Math.PI * ((f0 - plan.fc) * t + 0.5 * sw * t * t / TC);
    re[j] = w * Math.cos(ph); im[j] = w * Math.sin(ph);
  }
  return { re, im };
}

// Streaming front end: band-pass FIR folded with the mixer, decimation, chirp matched filter, peak picking.
class BasebandRx {
  constructor({ fs, fc, D, cutoff, trans, tmpl, thr, reportThr, keepS }) {
    Object.assign(this, { fs, fc, D, thr, reportThr });
    this.fsb = fs / D;
    const taps = Math.ceil(3.3 * fs / trans) | 1, mid = (taps - 1) / 2, h = new Float64Array(taps);
    let sum = 0;
    for (let k = 0; k < taps; k++) {
      const t = k - mid;
      const sinc = t === 0 ? 2 * cutoff / fs : Math.sin(2 * Math.PI * cutoff * t / fs) / (Math.PI * t);
      h[k] = sinc * (0.54 - 0.46 * Math.cos(2 * Math.PI * k / (taps - 1)));
      sum += h[k];
    }
    const w = 2 * Math.PI * fc / fs;
    this.hr = new Float32Array(taps); this.hq = new Float32Array(taps);
    for (let k = 0; k < taps; k++) { this.hr[k] = h[k] / sum * Math.cos(w * k); this.hq[k] = h[k] / sum * Math.sin(w * k); }
    this.taps = taps;
    this.hist = new Float32Array(0);
    this.g0 = 0;
    this.nextOut = Math.ceil((taps - 1) / D) * D;
    this.cap = 1 << 15;
    this.re = new Float32Array(this.cap); this.im = new Float32Array(this.cap);
    this.pw = new Float32Array(this.cap); this.corr = new Float32Array(this.cap);
    this.bStart = 0; this.bLen = 0;
    this.keep = Math.round(keepS * this.fsb);
    this.tr = tmpl.re; this.ti = tmpl.im; this.Lt = tmpl.re.length;
    this.tE = 0; for (let i = 0; i < this.Lt; i++) this.tE += tmpl.re[i] ** 2 + tmpl.im[i] ** 2;
    this.corrNext = 0; this.scanNext = 0; this.lastPeak = -1e12;
    this.cands = [];
    this.lastFrame = null;
  }

  push(x) {
    const buf = new Float32Array(this.hist.length + x.length);
    buf.set(this.hist); buf.set(x, this.hist.length);
    const g0 = this.g0, end = g0 + buf.length;
    const { taps, hr, hq, D } = this;
    const fcn = this.fc / this.fs;
    let n = this.nextOut;
    for (; n < end; n += D) {
      const base = n - g0;
      let ar = 0, ai = 0;
      for (let k = 0; k < taps; k++) { const v = buf[base - k]; ar += hr[k] * v; ai += hq[k] * v; }
      const ang = -2 * Math.PI * ((fcn * n) % 1);
      const c = Math.cos(ang), s = Math.sin(ang);
      this._pushBB(ar * c - ai * s, ar * s + ai * c);
    }
    this.nextOut = n;
    const keepFrom = Math.max(0, n - (taps - 1) - g0);
    this.hist = buf.slice(keepFrom);
    this.g0 = g0 + keepFrom;
    this._process();
  }

  _pushBB(r, i) {
    if (this.bLen === this.cap) this._compact();
    const j = this.bLen++;
    this.re[j] = r; this.im[j] = i; this.pw[j] = r * r + i * i;
  }

  _compact() {
    const end = this.bStart + this.bLen;
    let need = Math.min(end - this.keep, this.scanNext - this.Lt - 2, this.corrNext - 2);
    for (const c of this.cands) need = Math.min(need, Math.floor(c.t0) - 2);
    need = Math.max(need, this.bStart);
    const drop = need - this.bStart;
    if (drop < this.cap / 4) {
      const cap = this.cap * 2;
      for (const k of ['re', 'im', 'pw', 'corr']) { const a = new Float32Array(cap); a.set(this[k]); this[k] = a; }
      this.cap = cap;
    } else {
      for (const k of ['re', 'im', 'pw', 'corr']) this[k].copyWithin(0, drop, this.bLen);
      this.bStart += drop; this.bLen -= drop;
    }
  }

  _process() {
    const end = this.bStart + this.bLen;
    const { Lt, tr, ti, tE, re, im, pw, corr } = this;
    while (this.corrNext + Lt <= end) {
      const o = this.corrNext - this.bStart;
      let ar = 0, ai = 0, e = 0;
      for (let k = 0; k < Lt; k++) {
        const r = re[o + k], m = im[o + k];
        ar += r * tr[k] + m * ti[k];
        ai += m * tr[k] - r * ti[k];
        e += pw[o + k];
      }
      corr[o] = e > 0 ? Math.sqrt((ar * ar + ai * ai) / (e * tE)) : 0;
      this.corrNext++;
    }
    while (this.scanNext + Lt < this.corrNext) {
      const i = this.scanNext, o = i - this.bStart, v = corr[o];
      if (v >= this.thr && i - this.lastPeak > Lt) {
        let isMax = true;
        for (let k = Math.max(this.bStart, i - Lt); k <= i + Lt; k++) {
          if (k !== i && corr[k - this.bStart] > v) { isMax = false; break; }
        }
        // a weak sync inside a frame that already decoded is its own echo
        const lf = this.lastFrame;
        if (isMax && lf && i > lf.t0 && i < lf.end && v < 0.6 * lf.corr) isMax = false;
        if (isMax) {
          const a = o > 0 ? corr[o - 1] : v, c = corr[o + 1];
          const den = a - 2 * v + c;
          const delta = den < 0 ? Math.max(-0.5, Math.min(0.5, 0.5 * (a - c) / den)) : 0;
          this.lastPeak = i;
          this.cands.push({ t0: i + delta, corr: v, done: false, stage: 0 });
          this.onSync?.(v);
        }
      }
      this.scanNext++;
    }
    for (const c of this.cands) this._advance(c);
    this.cands = this.cands.filter(c => !c.done);
  }

  _claim(c, end) {
    for (const o of this.cands) if (o !== c && o.t0 > c.t0 && o.t0 < end) o.done = true;
    this.lastFrame = { t0: c.t0, end, corr: c.corr };
  }
}

/**
 * Streaming receiver for one band and comb setting. push() raw mic samples; onFrame({ok, payload, net, mode}).
 * onSync(corr) on every chirp, onBusy(seconds) once a header says how long the frame will last.
 * Failed frames are kept for chaseS seconds and combined with later copies of the same frame.
 */
export class OfdmRx extends BasebandRx {
  constructor({ band, fs, onFrame = () => {}, comb = 1, thr = 0.3, reportThr = 0.6, keepS = 60, loopGain = 0.5, rateGain = 0.2, chaseS = 30 }) {
    const plan = ofdmPlan(band), BW = band.hi - band.lo;
    const n = Math.round(fs * TU);
    if (Math.abs(n - fs * TU) > 1e-9) throw new Error(`sample rate ${fs} not supported`);
    let D = 1;
    for (let d = 1; d <= n; d++) if (n % d === 0 && fs / d >= BW + 800) D = d;
    const fsb = fs / D;
    super({ fs, fc: plan.fc, D, cutoff: BW / 2 + 60, trans: Math.max(200, fsb - BW - 60), tmpl: chirpTemplate(plan, fs, D, fsb, comb), thr, reportThr, keepS });
    Object.assign(this, { plan, band, onFrame, G: comb, loopGain, rateGain, chaseS });
    this.Nb = n / D;
    const K = plan.K;
    this.all = Array.from({ length: K }, (_, k) => k);
    this.sets = Array.from({ length: comb }, (_, g) => this.all.filter(k => k % comb === g));
    this.tc = []; this.ts = [];
    for (let k = 0; k < K; k++) {
      const df = plan.freqs[k] - plan.fc;
      this.tc.push(Float64Array.from({ length: this.Nb }, (_, j) => Math.cos(-2 * Math.PI * df * j / fsb)));
      this.ts.push(Float64Array.from({ length: this.Nb }, (_, j) => Math.sin(-2 * Math.PI * df * j / fsb)));
    }
  }

  // DFT of the symbol whose useful part starts u seconds after the chirp; null until enough audio arrived.
  _symbol(c, u, cp, set = this.all) {
    const jw = Math.round(c.t0 + (u - WIN_EARLY * cp) * this.fsb);
    if (jw + this.Nb > this.bStart + this.bLen) return null;
    const o = jw - this.bStart, { K, freqs, fc } = this.plan, Nb = this.Nb;
    const Yr = new Float64Array(K), Yi = new Float64Array(K);
    const tw = (jw - c.t0) / this.fsb - u;
    for (const k of set) {
      const tc = this.tc[k], ts = this.ts[k];
      let ar = 0, ai = 0;
      for (let j = 0; j < Nb; j++) {
        const r = this.re[o + j], m = this.im[o + j];
        ar += r * tc[j] - m * ts[j];
        ai += r * ts[j] + m * tc[j];
      }
      const ang = 2 * Math.PI * (((fc * u) % 1) - (freqs[k] - fc) * tw);
      const c0 = Math.cos(ang), s0 = Math.sin(ang);
      Yr[k] = ar * c0 - ai * s0; Yi[k] = ar * s0 + ai * c0;
    }
    return { Yr, Yi, u };
  }

  // Clock offset and per-carrier noise from the two reference symbols.
  _refEstimate(c, A, B) {
    const K = this.plan.K;
    let sr = 0, si = 0;
    const rr = new Float64Array(K), ri = new Float64Array(K), w = new Float64Array(K);
    for (let k = 0; k < K; k++) {
      rr[k] = B.Yr[k] * A.Yr[k] + B.Yi[k] * A.Yi[k];
      ri[k] = B.Yi[k] * A.Yr[k] - B.Yr[k] * A.Yi[k];
      sr += rr[k]; si += ri[k];
      w[k] = Math.hypot(rr[k], ri[k]);
    }
    const thc = Math.atan2(si, sr), cc = Math.cos(thc), sc = Math.sin(thc);
    let sw = 0, kb = 0;
    for (let k = 0; k < K; k++) { sw += w[k]; kb += w[k] * k; }
    kb /= sw || 1;
    let num = 0, den = 0;
    for (let k = 0; k < K; k++) {
      const a = Math.atan2(ri[k] * cc - rr[k] * sc, rr[k] * cc + ri[k] * sc);
      num += w[k] * (k - kb) * a; den += w[k] * (k - kb) ** 2;
    }
    const slope = den > 0 ? num / den : 0;
    const dT = B.u - A.u;
    const om = new Float64Array(K), sig = new Float64Array(K);
    for (let k = 0; k < K; k++) {
      const th = thc + slope * (k - kb);
      om[k] = th / dT;
      const ct = Math.cos(th), st = Math.sin(th);
      const ar = A.Yr[k] * ct - A.Yi[k] * st, ai = A.Yr[k] * st + A.Yi[k] * ct;
      sig[k] = ((B.Yr[k] - ar) ** 2 + (B.Yi[k] - ai) ** 2) / 2;
    }
    const med = Array.from(sig).sort((a, b) => a - b)[K >> 1];
    const s2 = new Float64Array(K);
    for (let k = 0; k < K; k++) {
      let s = 0, n = 0;
      for (let d = -2; d <= 2; d++) if (k + d >= 0 && k + d < K) { s += sig[k + d]; n++; }
      s2[k] = Math.max(s / n, 0.3 * med, 1e-30);
    }
    c.om = om; c.s2 = s2;
  }

  // Differential demodulation of the carriers in `set` against each carrier's previous use, with common
  // phase error removal and frequency tracking (a phone moving in a hand). Soft bits go to buf.
  _diff(c, Y, set, n, m, buf) {
    const M = 1 << m, { freqs, fc } = this.plan, Q = set.length;
    const zr = new Float64Array(Q), zi = new Float64Array(Q);
    if (c.rate === undefined) { c.rate = 0; c.tl = Y.u; }
    const adv = c.rate * (Y.u - c.tl); c.tl = Y.u;
    if (adv) for (let k = 0; k < this.plan.K; k++) c.om[k] += adv * freqs[k] / fc;
    let Sr = 0, Si = 0, dTm = 0;
    for (let q = 0; q < Q; q++) {
      const k = set[q], dT = Y.u - c.pu[k];
      dTm += dT;
      const ar = Y.Yr[k] * c.pr[k] + Y.Yi[k] * c.pi[k], ai = Y.Yi[k] * c.pr[k] - Y.Yr[k] * c.pi[k];
      const ang = -((scr(n, k) - scr(n - 1, k)) * Math.PI / 2) - (c.om[k] - 0.5 * c.rate * dT * freqs[k] / fc) * dT;
      const ca = Math.cos(ang), sa = Math.sin(ang);
      zr[q] = ar * ca - ai * sa; zi[q] = ar * sa + ai * ca;
      const w = Math.hypot(zr[q], zi[q]) / c.s2[k], th = M * Math.atan2(zi[q], zr[q]);
      Sr += w * Math.cos(th); Si += w * Math.sin(th);
    }
    dTm /= Q || 1;
    const phi = Sr || Si ? Math.atan2(Si, Sr) / M : 0;
    const cph = Math.cos(phi), sph = Math.sin(phi);
    let er = 0, ew = 0;
    const met = new Float64Array(M);
    for (let q = 0; q < Q; q++) {
      const k = set[q];
      const r0 = zr[q] * cph + zi[q] * sph, i0 = zi[q] * cph - zr[q] * sph;
      let best = 0;
      for (let p = 0; p < M; p++) {
        const a = 2 * Math.PI * p / M;
        met[p] = r0 * Math.cos(a) + i0 * Math.sin(a);
        if (met[p] > met[best]) best = p;
      }
      const scale = 2 / c.s2[k];
      for (let b = m - 1; b >= 0; b--) {
        let m0 = -Infinity, m1 = -Infinity;
        for (let p = 0; p < M; p++) { const v = met[p]; if ((grayLabel(p) >> b) & 1) { if (v > m1) m1 = v; } else if (v > m0) m0 = v; }
        buf[k * m + (m - 1 - b)] = Math.max(-40, Math.min(40, (m0 - m1) * scale));
      }
      const a = 2 * Math.PI * best / M;
      const e = Math.atan2(i0 * Math.cos(a) - r0 * Math.sin(a), r0 * Math.cos(a) + i0 * Math.sin(a));
      const wgt = Math.hypot(r0, i0) / c.s2[k];
      er += wgt * e; ew += wgt;
      c.pr[k] = Y.Yr[k]; c.pi[k] = Y.Yi[k]; c.pu[k] = Y.u;
    }
    if (ew > 0 || phi) {
      const fe = (phi + (ew > 0 ? er / ew : 0)) / dTm;
      const d = this.loopGain * fe;
      for (let k = 0; k < this.plan.K; k++) c.om[k] += d * freqs[k] / fc;
      c.rate += this.rateGain * 2 * fe / dTm;
    }
  }

  _walk(c, P, cp, m, soft) {
    const G = this.G;
    while (c.i < P.u.length) {
      const g = P.grp[c.i], set = g < 0 ? this.all : this.sets[g];
      const Y = this._symbol(c, P.u[c.i], P.cp[c.i] ?? cp, set);
      if (!Y) return false;
      if (G > 1 && P.sup[c.i] === 2) { for (const k of set) { c.pr[k] = Y.Yr[k]; c.pi[k] = Y.Yi[k]; c.pu[k] = Y.u; } }
      else {
        this._diff(c, Y, set, P.n[c.i], m, c.sbuf);
        if (g < 0 || g === G - 1) for (const v of c.sbuf) soft.push(v);
      }
      c.i++;
    }
    return true;
  }

  _advance(c) {
    const { K, NH } = this.plan, G = this.G;
    if (c.stage === 0) {
      c.ph = physSymbols(this.plan, CP_H, 0, G);
      const A = this._symbol(c, c.ph.u[0], CP_H); if (!A) return;
      const B = this._symbol(c, c.ph.u[1], CP_H); if (!B) return;
      this._refEstimate(c, A, B);
      c.pr = Float64Array.from(B.Yr); c.pi = Float64Array.from(B.Yi); c.pu = new Float64Array(K).fill(B.u);
      c.i = 2; c.hsoft = []; c.sbuf = new Float64Array(K); c.stage = 1;
    }
    if (c.stage === 1) {
      if (!this._walk(c, c.ph, CP_H, 1, c.hsoft)) return;
      const LH = NH * K, ph = F.interleaver(LH), sum = new Float64Array(HDR_CODED);
      for (let i = 0; i < LH; i++) sum[i % HDR_CODED] += c.hsoft[ph[i]];
      const [L, flags, cr] = F.bitsToBytes(F.viterbi(sum, HDR_BITS, '1/2').bits);
      const mi = flags & 3, ri = (flags >> 2) & 3, ci = (flags >> 4) & 3;
      if (F.crc8([L, flags]) !== cr || mi > 2 || ri > 2 || flags >> 7) return this._fail(c);
      const net = !!(flags & FLAG_NET);
      c.hdr = { L, flags, net, NB: L + (net ? NET_BYTES : 0), mod: MODS[mi], m: mi + 1, rate: F.RATES[ri], cp: CP_CODES[ci] };
      c.Nc = F.codedLength((c.hdr.NB + 4) * 8, c.hdr.rate);
      c.Ns = Math.ceil(c.Nc / (K * c.hdr.m));
      c.D = physSymbols(this.plan, c.hdr.cp, c.Ns, G);
      c.dsoft = []; c.sbuf = new Float64Array(K * c.hdr.m); c.stage = 2;
      c.seconds = ofdmInfo({ band: this.band, mod: c.hdr.mod, rate: c.hdr.rate, cp: c.hdr.cp, L, net, comb: G }).seconds;
      this.onBusy?.(Math.max(0, (c.t0 + c.seconds * this.fsb - (this.bStart + this.bLen)) / this.fsb));
    }
    if (c.stage === 2) {
      const { m, cp, NB, L } = c.hdr;
      if (!this._walk(c, c.D, cp, m, c.dsoft)) return;
      const LD = c.Ns * K * m, pd = F.interleaver(LD), soft = new Float64Array(c.Nc);
      for (let i = 0; i < c.Nc; i++) soft[i] = c.dsoft[pd[i]];
      const plain = this._tryDecode(soft, c.hdr) || (this.chaseS > 0 ? this._chase(c, soft) : null);
      if (!plain) return this._fail(c);
      c.done = true;
      this._claim(c, c.t0 + c.seconds * this.fsb);
      this.onFrame({ ok: true, payload: plain.slice(NB - L), net: c.hdr.net ? netDecode(plain) : null, mode: { mod: c.hdr.mod, comb: G } });
    }
  }

  _tryDecode(soft, { L, flags, rate, NB }) {
    const bytes = F.bitsToBytes(F.viterbi(soft, (NB + 4) * 8, rate).bits);
    const plain = F.whiten(bytes.subarray(0, NB));
    const crc = F.crc32([L, flags, ...plain]);
    const got = ((bytes[NB] << 24) | (bytes[NB + 1] << 16) | (bytes[NB + 2] << 8) | bytes[NB + 3]) >>> 0;
    return crc === got ? plain : null;
  }

  // Chase combining: add the soft bits of failed copies with the same header and decode again.
  _chase(c, soft) {
    const key = c.hdr.L + ':' + c.hdr.flags, now = c.t0 / this.fsb;
    this.chaseStore = (this.chaseStore || []).filter(e => now - e.t < this.chaseS && now > e.t);
    const same = this.chaseStore.filter(e => e.key === key);
    const tries = [];
    if (same.length > 1) tries.push(same);
    for (const e of same.slice(-6).reverse()) tries.push([e]);
    for (const set of tries) {
      const sum = Float64Array.from(soft);
      for (const e of set) for (let i = 0; i < sum.length; i++) sum[i] += e.soft[i];
      const plain = this._tryDecode(sum, c.hdr);
      if (plain) { this.chaseStore = this.chaseStore.filter(e => !set.includes(e)); return plain; }
    }
    this.chaseStore.push({ key, soft, t: now });
    if (this.chaseStore.length > 12) this.chaseStore.shift();
    return null;
  }

  _fail(c) {
    c.done = true;
    if (c.corr >= this.reportThr) this.onFrame({ ok: false });
  }
}
