// FFT, windows and the safety check that every sound passes before it is played.

const twCache = new Map();
function twiddles(n) {
  let t = twCache.get(n);
  if (!t) {
    const c = new Float64Array(n / 2), s = new Float64Array(n / 2);
    for (let k = 0; k < n / 2; k++) { c[k] = Math.cos(-2 * Math.PI * k / n); s[k] = Math.sin(-2 * Math.PI * k / n); }
    twCache.set(n, t = { c, s });
  }
  return t;
}

/** In-place radix-2 complex FFT; n must be a power of 2. */
export function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  const { c, s } = twiddles(n);
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1, step = n / len;
    for (let i = 0; i < n; i += len) {
      for (let k = 0; k < half; k++) {
        const wr = c[k * step], wi = s[k * step];
        const a = i + k, b = a + half;
        const tr = re[b] * wr - im[b] * wi, ti = re[b] * wi + im[b] * wr;
        re[b] = re[a] - tr; im[b] = im[a] - ti;
        re[a] += tr; im[a] += ti;
      }
    }
  }
}

const winCache = new Map();
export function hann(n) {
  let w = winCache.get('h' + n);
  if (!w) { w = Float64Array.from({ length: n }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / n)); winCache.set('h' + n, w); }
  return w;
}
function blackmanHarris(n) {
  let w = winCache.get('bh' + n);
  if (!w) {
    w = Float64Array.from({ length: n }, (_, i) => {
      const x = 2 * Math.PI * i / n;
      return 0.35875 - 0.48829 * Math.cos(x) + 0.14128 * Math.cos(2 * x) - 0.01168 * Math.cos(3 * x);
    });
    winCache.set('bh' + n, w);
  }
  return w;
}

/**
 * Refuses a sound if any frequency below guardHz comes within marginDb of its loudest frequency, if all the
 * energy below guardHz together does (clicks), if the peak itself is below guardHz, or if it is too loud.
 * Max-hold spectrum, so a single short click cannot be averaged away.
 */
export function safetyCheck(x, fs, guardHz, { marginDb = 50, nfft = 4096, maxAbs = 0.7 } = {}) {
  let peakAbs = 0;
  for (const v of x) {
    if (!Number.isFinite(v)) return { ok: false, reason: 'not a number' };
    peakAbs = Math.max(peakAbs, Math.abs(v));
  }
  if (peakAbs > maxAbs) return { ok: false, reason: `too loud (${peakAbs.toFixed(2)})` };
  const win = blackmanHarris(nfft);
  let wsum = 0, enbw = 0;
  for (const w of win) { wsum += w; enbw += w * w; }
  enbw = enbw * nfft / (wsum * wsum);
  const hop = nfft / 4, nb = nfft / 2 + 1, maxP = new Float64Array(nb);
  const re = new Float64Array(nfft), im = new Float64Array(nfft);
  for (let s = -nfft + hop; s < x.length; s += hop) {
    let any = false;
    for (let i = 0; i < nfft; i++) {
      const idx = s + i, v = idx >= 0 && idx < x.length ? x[idx] : 0;
      if (v) any = true;
      re[i] = v * win[i]; im[i] = 0;
    }
    if (!any) continue;
    fft(re, im);
    for (let k = 0; k < nb; k++) maxP[k] = Math.max(maxP[k], re[k] * re[k] + im[k] * im[k]);
  }
  const binHz = fs / nfft, db = p => 10 * Math.log10(p + 1e-30);
  let pk = 1;
  for (let k = 1; k < nb; k++) if (maxP[k] > maxP[pk]) pk = k;
  if (pk * binHz < guardHz) return { ok: false, reason: `peak at ${(pk * binHz).toFixed(0)} Hz` };
  let worst = 0, below = 0;
  for (let k = 0; k * binHz < guardHz; k++) { worst = Math.max(worst, maxP[k]); below += maxP[k]; }
  if (db(worst) - db(maxP[pk]) > -marginDb) return { ok: false, reason: 'energy below the guard' };
  if (db(below / enbw) - db(maxP[pk]) > -marginDb) return { ok: false, reason: 'broadband energy below the guard' };
  return { ok: true };
}
