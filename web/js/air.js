// Sharing the air: is someone sending right now, and when is it our turn.

/**
 * Energy detector against a per-bin noise floor (minimum over the last ~3 s of smoothed power).
 * Energy that also shows up in refBand, where nobody transmits, is room noise and is ignored.
 */
export class AirSense {
  constructor({ frames = 3, ratioThr = 2, binThrDb = 15, win = 140, alpha = 0.2, bias = 2.3, refBand = [17000, 18300] } = {}) {
    Object.assign(this, { frames, ratioThr, binThr: 10 ** (binThrDb / 10), win, alpha, bias, refBand });
    this.reset();
  }
  reset() { this.floor = null; this.sm = null; this.ring = []; this.rows = []; this.n = 0; this.f0 = -1; }
  push(dbRow, f0, binHz) {
    let mx = -Infinity; for (const v of dbRow) if (v > mx) mx = v;
    if (mx < -160) return;
    if (!this.sm || this.sm.length !== dbRow.length || this.f0 !== f0) this.reset();
    this.f0 = f0; this.binHz = binHz;
    const p = Float64Array.from(dbRow, v => 10 ** (v / 10));
    if (!this.sm) this.sm = Float64Array.from(p);
    else for (let k = 0; k < p.length; k++) this.sm[k] += this.alpha * (p[k] - this.sm[k]);
    this.ring.push(Float64Array.from(this.sm)); if (this.ring.length > this.win) this.ring.shift();
    this.rows.push(p); if (this.rows.length > this.frames) this.rows.shift();
    this.n++;
    const fl = this.floor && this.floor.length === p.length ? this.floor : (this.floor = new Float64Array(p.length));
    fl.fill(Infinity);
    for (const r of this.ring) for (let k = 0; k < r.length; k++) if (r[k] < fl[k]) fl[k] = r[k];
    const b = 1 + (this.bias - 1) * Math.min(1, this.ring.length / this.win);
    for (let k = 0; k < fl.length; k++) fl[k] *= b;
  }
  _ratio(lo, hi) {
    const a = Math.max(0, Math.floor((lo - this.f0) / this.binHz)), b = Math.min(this.floor.length - 1, Math.ceil((hi - this.f0) / this.binHz));
    if (b < a) return { mean: 1, maxBin: 1 };
    let best = 0, maxBin = 0;
    for (const p of this.rows) {
      let s = 0;
      for (let k = a; k <= b; k++) { const r = p[k] / this.floor[k]; s += r; if (r > maxBin) maxBin = r; }
      best = Math.max(best, s / (b - a + 1));
    }
    return { mean: best, maxBin };
  }
  busy(lo, hi) {
    if (!this.floor || this.n < 20) return false;
    const r = this._ratio(lo, hi);
    if (!(r.mean > this.ratioThr || r.maxBin > this.binThr)) return false;
    const ref = this._ratio(this.refBand[0], this.refBand[1]);
    return !(ref.mean > this.ratioThr && r.mean < 3 * ref.mean);
  }
}

/**
 * Listen before talk with random backoff (CSMA/CA). The air must be idle for senseMs, then a random
 * number of slots is counted down; a busy slot freezes the countdown, so whoever waited longest goes next.
 * Resolves {ok}; ok is false on timeout or when cancelled.
 */
export async function lbtWait({ isBusy, sleep, now, rand = Math.random, slotMs = 200, cw0 = 8, cwMax = 32, senseMs = 100,
  pollMs = 20, timeoutMs = 20000, onBusy = () => {}, cancelled = () => false }) {
  const t0 = now();
  let cw = cw0, slots = Math.floor(rand() * cw), backoffs = 0;
  for (;;) {
    let idle = 0;
    while (idle < senseMs) {
      if (cancelled() || now() - t0 > timeoutMs) return { ok: false };
      await sleep(pollMs);
      if (isBusy()) { idle = 0; onBusy(); } else idle += pollMs;
    }
    if (slots === 0) return { ok: true };
    let busy = false;
    for (let t = 0; t < slotMs; t += pollMs) { await sleep(pollMs); if (isBusy()) { busy = true; break; } }
    if (!busy) { slots--; continue; }
    backoffs++; onBusy();
    if (backoffs < 4) continue;
    cw = Math.min(cw * 2, cwMax); slots = Math.max(slots, Math.floor(rand() * cw));
  }
}
