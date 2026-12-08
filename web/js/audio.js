// Audio output, raw microphone input and the screen wake lock.

let ctx = null, current = null, workletLoaded = false;

export function audioCtx() {
  ctx ??= new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' });
  return ctx;
}

export async function resume() {
  const c = audioCtx();
  if (c.state !== 'running') await c.resume();
  return c;
}

const FADE = Float32Array.from({ length: 128 }, (_, i) => 0.5 + 0.5 * Math.cos(Math.PI * i / 127));

/** Plays a mono buffer. Returns {ended, stop(), startTime}; stopping always fades out, never cuts. */
export function playSamples(samples) {
  const c = audioCtx();
  stopPlayback();
  const buf = c.createBuffer(1, samples.length, c.sampleRate);
  buf.copyToChannel(samples, 0);
  const src = c.createBufferSource(), g = c.createGain();
  src.buffer = buf;
  src.connect(g).connect(c.destination);
  const startTime = c.currentTime + 0.05;
  src.start(startTime);
  const h = { src, g, startTime, stopped: false };
  h.ended = new Promise(res => { src.onended = () => { h.stopped = true; if (current === h) current = null; res(); }; });
  h.stop = () => fadeOut(h);
  return (current = h);
}

function fadeOut(h) {
  if (!h || h.stopped) return;
  h.stopped = true;
  const now = audioCtx().currentTime;
  try {
    h.g.gain.cancelScheduledValues(now);
    h.g.gain.setValueAtTime(1, now);
    h.g.gain.setValueCurveAtTime(FADE, now + 0.002, 0.06);
    h.src.stop(now + 0.09);
  } catch { /* already stopped */ }
  if (current === h) current = null;
}

export function stopPlayback() { fadeOut(current); }

/** Microphone with every kind of voice processing turned off. onBlock receives one Float32Array per channel. */
export async function startMic(onBlock) {
  const c = await resume();
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, voiceIsolation: false, channelCount: { ideal: 2 } },
  });
  const track = stream.getAudioTracks()[0];
  try { await track.applyConstraints({ echoCancellation: false, noiseSuppression: false, autoGainControl: false }); } catch { /* not supported */ }
  if (!workletLoaded) { await c.audioWorklet.addModule('js/mic-worklet.js'); workletLoaded = true; }
  const src = c.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(c, 'mic-tap', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
  node.port.onmessage = e => onBlock(e.data);
  src.connect(node);
  node.connect(c.destination); // keeps the node running; it outputs silence
  return {
    rate: c.sampleRate,
    settings: track.getSettings?.() ?? {},
    stop() {
      try { src.disconnect(); node.disconnect(); node.port.onmessage = null; } catch { /* gone */ }
      stream.getTracks().forEach(t => t.stop());
    },
  };
}

let lock = null, wantLock = false;
export async function setWakeLock(on) {
  wantLock = on;
  if (!on) { try { await lock?.release(); } catch { /* gone */ } lock = null; return; }
  try { lock = await navigator.wakeLock?.request('screen'); lock?.addEventListener('release', () => { lock = null; }); } catch { /* not allowed */ }
}
document.addEventListener('visibilitychange', () => {
  if (wantLock && !lock && document.visibilityState === 'visible') setWakeLock(true);
});
