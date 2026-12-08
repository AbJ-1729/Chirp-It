// node test/protocol.mjs: items through a simulated room and back, safety of every frame, relay planning.
import * as P from '../web/js/protocol.js';
import { unpackObject } from '../web/js/fountain.js';
import { safetyCheck } from '../web/js/dsp.js';
import { mulberry32 } from '../web/js/fec.js';

let failed = 0;
const check = (ok, msg) => { if (!ok) { failed++; console.log('   FAIL: ' + msg); } };
const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const gauss = r => { let u = 0; while (u === 0) u = r(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * r()); };

// Frames of several senders in one recording, with two echoes and noise; some frames lost.
async function room(senders, { fs = 48000, snrDb = 18, lose = new Set(), seed = 1 } = {}) {
  const rng = mulberry32(seed), parts = [];
  let t = 0.5;
  for (const { tx, frames } of senders) for (let j = 0; j < frames; j++) {
    const s = tx.frame(fs, 0.2);
    parts.push({ s: lose.has(parts.length) ? null : s, at: t });
    t += s.length / fs + P.GAP_S;
  }
  const y = new Float32Array(Math.ceil((t + 1) * fs));
  let ps = 0, pn = 0;
  for (const p of parts) {
    if (!p.s) continue;
    const o = Math.round(p.at * fs);
    for (const [d, g] of [[0, 1], [0.004, 0.4], [0.012, 0.2]]) {
      const od = o + Math.round(d * fs);
      for (let i = 0; i < p.s.length; i++) y[od + i] += 0.05 * g * p.s[i];
    }
    for (const v of p.s) { ps += (0.05 * v) ** 2; pn++; }
  }
  const sig = Math.sqrt(ps / pn / 10 ** (snrDb / 10) * (fs / 2) / (P.BAND.hi - P.BAND.lo));
  for (let i = 0; i < y.length; i++) y[i] += sig * gauss(rng);
  const items = [];
  const rx = new P.ShareRx({ fs, self: 999, onItem: (it, info) => items.push({ it, info }) });
  for (let i = 0; i < y.length; i += 2048) rx.push(y.subarray(i, i + 2048));
  await new Promise(r => setTimeout(r, 50));
  return items;
}

console.log('1) Items survive packing');
{
  const r = mulberry32(3);
  const cases = [
    { type: 'text', text: 'Hello room 👋 meeting moved to 4 pm' },
    { type: 'link', text: 'https://forms.gle/abc123XYZ' },
    { type: 'text', text: 'lorem ipsum dolor sit amet '.repeat(40) },
    { type: 'file', name: 'photo.jpg', mime: 'image/jpeg', bytes: Uint8Array.from({ length: 3000 }, () => (r() * 256) | 0) },
    { type: 'file', name: 'naïve 文件.pdf', mime: 'application/pdf', bytes: new Uint8Array(0) },
  ];
  for (const c of cases) {
    const back = await P.parseObject(unpackObject(await P.buildObject(c, 'Asha')));
    const ok = back && back.type === c.type && back.sender === 'Asha' &&
      (c.type === 'file' ? back.name === c.name && back.mime === c.mime && same(back.bytes, c.bytes) : back.text === c.text);
    check(ok, 'pack ' + c.type);
  }
  check(P.asLink('www.example.com/x') === 'https://www.example.com/x' && P.asLink('javascript:alert(1)') === null && P.asLink('two words') === null, 'link detection');
  console.log(`   ${cases.length} items`);
}

console.log('2) Through a simulated room, both speeds, 48 and 44.1 kHz');
const fileBytes = Uint8Array.from({ length: 400 }, (_, i) => (i * 37) & 255);
for (const fs of [48000, 44100]) for (const speedId of ['fast', 'far']) {
  const speed = P.SPEEDS[speedId];
  const link = new P.ItemSender(await P.buildObject({ type: 'link', text: 'https://example.org/register?event=42' }, 'Host'), { speed, src: 0x1234 });
  const file = new P.ItemSender(await P.buildObject({ type: 'file', name: 'agenda.txt', mime: 'text/plain', bytes: fileBytes }, 'Host'), { speed, src: 0x1234 });
  const items = await room([{ tx: link, frames: 3 }, { tx: file, frames: file.total }], { fs, lose: new Set([0, 1, 4]), seed: fs + speedId.length });
  const gotLink = items.some(i => i.it.type === 'link'), gotFile = items.some(i => i.it.type === 'file' && same(i.it.bytes, fileBytes));
  console.log(`   ${fs} Hz ${speedId}: link ${gotLink ? 'ok' : 'MISSING'}, file in ${file.K} pieces ${gotFile ? 'ok' : 'MISSING'}`);
  check(gotLink && gotFile && items.length === 2, `room ${fs} ${speedId}`);
}

console.log('3) Own frames are ignored, two senders are kept apart');
{
  const speed = P.SPEEDS.fast;
  const tx = async (text, src) => new P.ItemSender(await P.buildObject({ type: 'text', text }, 'x'), { speed, src });
  const items = await room([{ tx: await tx('from A', 1), frames: 1 }, { tx: await tx('from B', 2), frames: 1 }, { tx: await tx('mine', 999), frames: 1 }]);
  const texts = items.map(i => i.it.text).sort().join(',');
  console.log(`   received: ${texts}`);
  check(texts === 'from A,from B', 'senders');
}

console.log('4) Every frame passes the safety check (nothing below 18.5 kHz)');
for (const fs of [48000, 44100]) for (const speed of Object.values(P.SPEEDS)) {
  const s = new P.ItemSender(new Uint8Array(200).fill(9), { speed, src: 5 }).frame(fs, 0.3);
  const rep = safetyCheck(s, fs, P.BAND.lo - 500);
  check(rep.ok, `safety ${fs} ${speed.mod}: ${rep.reason}`);
}
console.log(`   ${P.BAND.lo - 500} Hz guard: checked`);

console.log('5) Time to send once');
for (const n of [40, 300, 2000, 8000]) {
  const f = P.airSeconds(n + 20, P.SPEEDS.fast).seconds, l = P.airSeconds(n + 20, P.SPEEDS.far).seconds;
  console.log(`   ${String(n).padStart(5)} B: nearby ${f.toFixed(0).padStart(4)} s, far ${l.toFixed(0).padStart(5)} s`);
}

console.log('6) A far phone that missed most pieces completes from a relay');
{
  const speed = P.SPEEDS.fast, bytes = Uint8Array.from({ length: 700 }, (_, i) => (i * 131 + 7) & 255);
  const obj = await P.buildObject({ type: 'file', name: 'slide.webp', mime: 'image/webp', bytes }, 'Priya');
  const orig = new P.ItemSender(obj, { speed, src: 0x2222 });
  const relay = new P.ItemSender(obj, { speed, src: 0x2222, objId: orig.objId, esi0: P.relayEsi0(), hops: 1 });
  relay.total = P.relayFrames(relay.K);
  const lose = new Set(Array.from({ length: orig.total }, (_, i) => i).filter(i => i % 4 !== 1));
  const items = await room([{ tx: orig, frames: orig.total }, { tx: relay, frames: relay.total }], { lose, seed: 9 });
  const got = items.find(i => i.it.type === 'file');
  console.log(`   heard ${orig.total - lose.size} of ${orig.total} original frames + ${relay.total} relayed: ${got ? 'complete' : 'MISSING'}`);
  check(got && same(got.it.bytes, bytes) && got.it.sender === 'Priya' && items.length === 1, 'relay completes item once');
}

console.log('7) Exactly one phone relays; relays yield to new messages');
{
  let one = 0;
  for (let seed = 1; seed <= 500; seed++) {
    const rand = mulberry32(seed);
    const phones = [0, 1, 2].map(() => ({ p: new P.RelayPlanner({ rand }), relaying: null, esi0: P.RELAY_ESI0 + ((rand() * 60000) | 0), stopped: false }));
    const key = '4660:77';
    for (const ph of phones) { ph.p.heard(key, 0, 3, 0); ph.p.got(key, { K: 8 }, 100 + rand() * 300); }
    for (let t = 0; t < 30000; t += 100) {
      for (const ph of phones) {
        if (!ph.relaying && !ph.stopped) { const r = ph.p.next(t); if (r) ph.relaying = { r, t }; }
        else if (ph.relaying && ph.p.shouldStop(ph.relaying.r, ph.esi0, t)) { ph.relaying = null; ph.stopped = true; }
      }
      for (const a of phones) if (a.relaying) {
        const dt = t - a.relaying.t;
        if (dt >= 400 && (dt - 400) % 1800 < 100) for (const b of phones) if (b !== a) b.p.heard(key, 1, a.esi0 + Math.floor((dt - 400) / 1800), t);
      }
    }
    if (phones.filter(ph => ph.relaying).length === 1) one++;
  }
  console.log(`   500 rooms of 3 phones: exactly one relay in ${one}`);
  check(one === 500, 'exactly one relay');
  const p = new P.RelayPlanner({ rand: () => 0 }); p.got('1:1', { K: 4 }, 0); p.heard('1:1', 0, 0, 0);
  const r = p.next(6000);
  p.heard('9:9', 0, 0, 7000);
  check(r && p.shouldStop(r, 5000, 7100) === 'someone is sending something new', 'yield to new messages');
  check(!new P.RelayPlanner().got('2:2', { K: 300 }, 0), 'big items not relayed');
}

console.log(failed ? `\n${failed} FAILED` : '\nAll tests passed');
process.exit(failed ? 1 : 0);
