// The composer and synthesiser. Self-contained on purpose: render.js turns this function into source
// text to build a Blob worker (the only kind that works when index.html is opened from disk), and the
// tests run it in Node. Nothing in here may touch the DOM, Web Audio or any outer variable.
//
// render(sound, seed, k) is a pure function: section k of a given seed is always the same audio.
function synthFactory() {
  'use strict';

  const SR = 48000;
  const PU = 3000; // one pulse: 1/16 s in frames. Every note onset is a multiple of this.
  const TAU = Math.PI * 2;

  // ---------- Small helpers ----------

  const hash = (...parts) => {
    let h = 2166136261;
    for (const c of parts.join('|')) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
    return h >>> 0;
  };
  const rng = (seed) => () => { // mulberry32
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const hz = (midi) => 440 * 2 ** ((midi - 69) / 12);
  const db = (d) => 10 ** (d / 20);
  const cents = (c) => 2 ** (c / 1200);
  const fold = (m, lo, hi) => { while (m > hi) m -= 12; while (m < lo) m += 12; return m; };
  const sc = (x) => (x <= 0 ? 0 : x >= 1 ? 1 : 0.5 - 0.5 * Math.cos(Math.PI * x));
  const panL = (p) => Math.cos(p * Math.PI / 2);
  const panR = (p) => Math.sin(p * Math.PI / 2);

  // ---------- Wavetables ----------

  const TS = 4096;
  function wavetable(tilt, harmonics, seed) {
    const r = rng(seed), t = new Float32Array(TS + 1);
    for (let n = 1; n <= harmonics; n++) {
      const a = n ** -tilt / (1 + (n / 12) ** 4), ph = n === 1 ? 0 : r() * TAU;
      for (let i = 0; i < TS; i++) t[i] += a * Math.sin(TAU * n * i / TS + ph);
    }
    let e = 0;
    for (let i = 0; i < TS; i++) e += t[i] * t[i];
    const g = 0.35 / Math.sqrt(e / TS);
    for (let i = 0; i < TS; i++) t[i] *= g;
    t[TS] = t[0];
    return t;
  }
  const WAVES = { pad: wavetable(1.35, 24, 3), pluck: wavetable(1.05, 20, 5), soft: wavetable(1.8, 12, 9) };

  // ---------- State-variable filter: returns low-pass, leaves band-pass in s.bp ----------

  const svf = () => ({ a: 0, b: 0, bp: 0 });
  const coef = (fc) => Math.tan(Math.PI * Math.min(fc, 20000) / SR);
  function filt(s, x, g, q) {
    const h = 1 / (1 + g * (g + q)), v3 = x - s.b, v1 = h * (s.a + g * v3), v2 = s.b + g * v1;
    s.a = 2 * v1 - s.a; s.b = 2 * v2 - s.b; s.bp = v1;
    return v2;
  }

  // ---------- Instruments. Each adds into a stereo bus { l, r }; t0 is in frames ----------

  function pad(bus, { wave, f, t0, dur, attack, release, gain, lo, hi, period, phase, r }) {
    const n = Math.min(bus.l.length - t0, ((dur + release) * SR) | 0);
    const voices = [[-9, 0.10], [-3, 0.36], [4, 0.66], [8, 0.90]].map(([c, p]) => ({
      cents: c + r() * 2 - 1, pos: r() * TS, inc: 0, gl: panL(p), gr: panR(p),
      rate: 0.05 + 0.1 * r(), ph: r() * TAU,
    }));
    const fl = svf(), fr = svf();
    let g = 0;
    for (let i = 0; i < n; i++) {
      const t = i / SR;
      if (!(i & 31)) {
        for (const v of voices) v.inc = f * cents(v.cents + 2.5 * Math.sin(TAU * v.rate * t + v.ph)) / SR * TS;
        g = coef(lo + (hi - lo) * (0.5 - 0.5 * Math.cos(TAU * t / period + phase)));
      }
      let L = 0, R = 0;
      for (let k = 0; k < 4; k++) {
        const v = voices[k];
        v.pos += v.inc; if (v.pos >= TS) v.pos -= TS;
        const j = v.pos | 0, x = wave[j] + (wave[j + 1] - wave[j]) * (v.pos - j);
        L += x * v.gl; R += x * v.gr;
      }
      const e = (t < attack ? sc(t / attack) : 1) * (t > dur ? 1 - sc((t - dur) / release) : 1) * gain;
      bus.l[t0 + i] += filt(fl, L, g, 1.4) * e;
      bus.r[t0 + i] += filt(fr, R, g, 1.4) * e;
    }
  }

  function pluck(bus, { f, t0, v, pan, base, amt, fd, dec, gain }) {
    const w = WAVES.pluck, n = Math.min(bus.l.length - t0, (dec * 7 * SR) | 0);
    const gl = panL(pan) * gain * v, gr = panR(pan) * gain * v;
    const i1 = f * cents(-5) / SR * TS, i2 = f * cents(5) / SR * TS, i3 = f / 2 / SR;
    const fade = Math.exp(-1 / (dec * SR)), s = svf();
    let p1 = 0, p2 = TS * 0.37, p3 = 0, g = 0, e = 1;
    for (let i = 0; i < n; i++) {
      if (!(i & 15)) g = coef(base + amt * v * Math.exp(-i / (fd * SR)));
      p1 += i1; if (p1 >= TS) p1 -= TS;
      p2 += i2; if (p2 >= TS) p2 -= TS;
      p3 += i3;
      let j = p1 | 0, x = w[j] + (w[j + 1] - w[j]) * (p1 - j);
      j = p2 | 0; x += w[j] + (w[j + 1] - w[j]) * (p2 - j);
      x += 0.22 * Math.sin(TAU * p3);
      if (i > 240) e *= fade;
      const y = filt(s, x, g, 1) * (i < 240 ? sc(i / 240) : e);
      bus.l[t0 + i] += y * gl; bus.r[t0 + i] += y * gr;
    }
  }

  // Sine with an optional second harmonic and a pitch drop from f2 to f.
  function tone(bus, { f, f2 = f, fd = 0.03, t0, attack, dec, gain, h = 0, pan = 0.5 }) {
    const n = Math.min(bus.l.length - t0, ((attack + dec * 7) * SR) | 0);
    const gl = Math.SQRT2 * panL(pan) * gain, gr = Math.SQRT2 * panR(pan) * gain;
    const rise = attack * SR, fade = Math.exp(-1 / (dec * SR)), bendFade = Math.exp(-1 / (fd * SR));
    let p = 0, bend = f2 - f, tail = Math.exp((rise - Math.ceil(rise)) / (dec * SR));
    for (let i = 0; i < n; i++) {
      p += (f + bend) / SR; bend *= bendFade;
      let e;
      if (i < rise) e = sc(i / rise); else { e = tail; tail *= fade; }
      const a = TAU * p, y = (h ? Math.sin(a) + h * Math.sin(2 * a) : Math.sin(a)) * e;
      bus.l[t0 + i] += y * gl; bus.r[t0 + i] += y * gr;
    }
  }

  function noiseHit(bus, { t0, f, q = 1.2, attack = 0.005, dec, gain, r, pan = 0.5 }) {
    const n = Math.min(bus.l.length - t0, ((attack + dec * 7) * SR) | 0), s = svf(), g = coef(f);
    const gl = panL(pan), gr = panR(pan);
    for (let i = 0; i < n; i++) {
      const t = i / SR;
      filt(s, r() * 2 - 1, g, q);
      const y = s.bp * q * gain * (t < attack ? sc(t / attack) : Math.exp(-(t - attack) / dec));
      bus.l[t0 + i] += y * gl; bus.r[t0 + i] += y * gr;
    }
  }

  // ---------- Recordings. A pack is { rate, index, mono: [samples], stereo: [left, right] } ----------

  const packs = {};
  const load = (sound, pack) => { packs[sound] = pack; };

  // Picks a recording within `reach` semitones, never the one used last time if there is another.
  function choose(items, midi, reach, r, last) {
    let near = items.filter((x) => Math.abs(x.midi - midi) <= reach);
    if (!near.length) {
      const best = Math.min(...items.map((x) => Math.abs(x.midi - midi)));
      near = items.filter((x) => Math.abs(x.midi - midi) < best + 0.5);
    }
    return different(near, r, last);
  }
  function different(items, r, last) {
    const i = Math.floor(r() * items.length);
    return items[i] === last && items.length > 1 ? items[(i + 1) % items.length] : items[i];
  }

  // Plays a recording at any pitch (cubic interpolation), damped after `dur` seconds.
  function play(bus, pack, item, { t0, midi, gain, pan = 0.5, dur = Infinity, damp = 0.12 }) {
    const shift = midi === undefined ? 0 : midi - item.midi; // drums have no pitch
    const step = pack.rate / SR * 2 ** (shift / 12);
    const n = Math.min(bus.l.length - t0, Math.floor((item.n - 3) / step)), held = dur * SR;
    const fade = Math.exp(-1 / (damp * SR)), wide = 'stereo' in item;
    const src = wide ? pack.stereo : pack.mono, trim = wide ? Math.SQRT2 : 1;
    [[bus.l, src[0], panL(pan)], [bus.r, src[src.length - 1], panR(pan)]].forEach(([out, x, side]) => {
      let g = gain * side * trim;
      for (let i = 0; i < n; i++) {
        const at = i * step, j = at | 0, f = at - j, k = item.at + j;
        const a = k > item.at ? x[k - 1] : 0, b = x[k], c = x[k + 1], d = x[k + 2];
        out[t0 + i] += g * (b + 0.5 * f * (c - a + f * (2 * a - 5 * b + 4 * c - d + f * (3 * (b - c) + d - a))));
        if (i >= held && (g *= fade) < 1e-5) break;
      }
    });
  }

  // Noise through two narrow band-passes: a soft bowed-glass sound.
  function air(bus, { f, t0, dur, attack, release, gain, r }) {
    const n = Math.min(bus.l.length - t0, ((dur + release) * SR) | 0), g = coef(f), q = 1 / 45;
    for (const b of [bus.l, bus.r]) {
      const s = svf(), z = svf();
      for (let i = 0; i < n; i++) {
        const t = i / SR;
        filt(s, r() * 2 - 1, g, q);
        filt(z, s.bp * q, g, q);
        b[t0 + i] += z.bp * q * gain * 9 * (t < attack ? sc(t / attack) : 1) * (t > dur ? 1 - sc((t - dur) / release) : 1);
      }
    }
  }

  // Constant noise floor. Neighbouring sections join at constant power.
  function bed(bus, { len, fade, lp, r }) {
    const x = fade * SR, k = 1 - Math.exp(-TAU * lp / SR), h = 1 - Math.exp(-TAU * 200 / SR);
    for (const b of [bus.l, bus.r]) {
      let a = 0, c = 0, d = 0;
      const n = Math.min(b.length, len + x);
      for (let i = 0; i < n; i++) {
        a += k * (r() * 2 - 1 - a); c += k * (a - c); d += h * (c - d);
        const e = i < x ? Math.sin(Math.PI / 2 * i / x) : i > len ? Math.cos(Math.PI / 2 * (i - len) / x) : 1;
        b[i] += (c - d) * e;
      }
    }
  }

  // ---------- Reverb: stereo noise tail, convolved by FFT (much faster than a ConvolverNode here) ----------

  const N = 2 ** 20;
  let twiddle = null;
  function fft(re, im) {
    if (!twiddle) {
      twiddle = { c: new Float64Array(N / 2), s: new Float64Array(N / 2) };
      for (let i = 0; i < N / 2; i++) { twiddle.c[i] = Math.cos(TAU * i / N); twiddle.s[i] = -Math.sin(TAU * i / N); }
    }
    const { c, s } = twiddle;
    for (let i = 1, j = 0; i < N; i++) {
      let b = N >> 1;
      for (; j & b; b >>= 1) j ^= b;
      j ^= b;
      if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    for (let half = 1; half < N; half <<= 1) {
      const step = N / 2 / half;
      for (let i = 0; i < N; i += 2 * half) {
        for (let k = 0, w = 0; k < half; k++, w += step) {
          const p = i + k, q = p + half, x = re[q] * c[w] - im[q] * s[w], y = re[q] * s[w] + im[q] * c[w];
          re[q] = re[p] - x; im[q] = im[p] - y; re[p] += x; im[p] += y;
        }
      }
    }
  }

  function impulse({ seconds, bright }) {
    const r = rng(99), pre = Math.round(0.016 * SR), n = Math.ceil(seconds * 1.1 * SR), out = [];
    let energy = 0;
    for (let c = 0; c < 2; c++) {
      const d = out[c] = new Float64Array(n);
      let a = 0, b = 0;
      for (let i = 0; i < n - pre; i++) {
        const t = i / SR; // highs die away faster than lows
        const k = 1 - Math.exp(-TAU * (bright * Math.exp(-2.2 * t / seconds) + 300) / SR);
        a += k * (r() * 2 - 1 - a); b += k * (a - b);
        d[i + pre] = b * Math.exp(-6.9 * t / seconds) * Math.min(1, t / 0.03);
        energy += d[i + pre] ** 2;
      }
    }
    const g = 1 / Math.sqrt(energy / 2);
    return out.map((d) => d.map((v) => v * g));
  }

  // Left and right travel together as the real and imaginary parts of one transform.
  function convolve(x, [hl, hr], spectrum = {}) {
    const n = x.l.length, hop = N - hl.length + 1, y = { l: new Float32Array(n), r: new Float32Array(n) };
    if (!spectrum.re) {
      spectrum.re = new Float64Array(N); spectrum.im = new Float64Array(N);
      spectrum.re.set(hl); spectrum.im.set(hr); fft(spectrum.re, spectrum.im);
    }
    const H = spectrum, re = new Float64Array(N), im = new Float64Array(N);
    for (let at = 0; at < n; at += hop) {
      re.fill(0); im.fill(0);
      re.set(x.l.subarray(at, at + hop)); im.set(x.r.subarray(at, at + hop));
      fft(re, im);
      for (let k = 0; k <= N / 2; k++) {
        const j = (N - k) % N;
        // Separate left (A, a) and right (B, b) at bin k; bin j is the mirror image.
        const ar = (re[k] + re[j]) / 2, ai = (im[k] - im[j]) / 2, br = (im[k] + im[j]) / 2, bi = (re[j] - re[k]) / 2;
        const cr = (H.re[k] + H.re[j]) / 2, ci = (H.im[k] - H.im[j]) / 2, dr = (H.im[k] + H.im[j]) / 2, di = (H.re[j] - H.re[k]) / 2;
        const lr = ar * cr - ai * ci, li = ar * ci + ai * cr, rr = br * dr - bi * di, ri = br * di + bi * dr;
        // Conjugated, so the forward transform below acts as the inverse.
        re[k] = lr - ri; im[k] = -(li + rr);
        re[j] = lr + ri; im[j] = -(rr - li);
      }
      fft(re, im);
      const end = Math.min(N, n - at);
      for (let i = 0; i < end; i++) { y.l[at + i] += re[i] / N; y.r[at + i] -= im[i] / N; }
    }
    return y;
  }

  const rooms = {};
  function reverb(sound, send) {
    const room = rooms[sound] = rooms[sound] || { ir: impulse(SOUNDS[sound].reverb), spectrum: {} };
    return convolve(send, room.ir, room.spectrum);
  }

  // ---------- The three sounds. `layers` values are [level dB, reverb send, drive] ----------

  const KEYS = [0, -5, 0, 5];
  const SECTIONS_PER_KEY = 12;

  const SOUNDS = {
    transit: {
      bpm: 120, pulses: 512, tail: 5, key: 50, trim: -2.2, binauralHz: 220,
      reverb: { seconds: 2.2, bright: 5000, returnDb: -6 },
      chords: {
        I: [0, [0, 7, 12, 14, 16]], ii: [2, [2, 5, 9, 12, 16]], IV: [5, [0, 5, 9, 14, 16]],
        V: [7, [-5, 2, 7, 12, 14]], vi: [9, [-3, 4, 7, 12, 14]],
      },
      progressions: ['I vi IV V', 'I IV vi IV', 'IV I ii vi', 'vi IV I V'],
      layers: {
        pad: [-13.7, 0.45, 1.5], arp: [1, 0.30, 1.3], echo: [1, 0.50, 0], bass: [-10.7, 0, 1.6],
        kick: [-11.6, 0.04, 0], hat: [-12.3, 0.15, 0], bed: [-34, 0, 0],
      },
      patterns: [
        [0, 2, 4, 2, 1, 3, 4, 3, 0, 2, 4, 2, 1, 3, 2, 1],
        [0, 1, 2, 3, 4, 3, 2, 1, 0, 1, 2, 3, 4, 3, 2, 1],
        [0, 4, 2, 4, 1, 4, 2, 4, 0, 4, 2, 4, 1, 4, 3, 4],
        [0, -1, 2, 4, -1, 3, 1, -1, 0, -1, 2, 4, -1, 3, 2, -1],
      ],
      compose({ chords, K, bus, rand, swell, hit, L, n, pattern }) {
        const velocity = [1, 0.5, 0.68, 0.5, 0.82, 0.5, 0.68, 0.55];
        const rp = rand('pad'), ra = rand('arp'), rh = rand('hat');
        const fill = Math.sqrt(16 / pattern.filter((ix) => ix >= 0).length); // patterns with rests are not quieter
        bed(bus.bed, { len: L, fade: 2, lp: 2600, r: rand('bed') });
        chords.forEach(([root, notes], c) => {
          const t = c * 128 * PU;
          notes.forEach((x, j) => pad(bus.pad, {
            wave: WAVES.pad, f: hz(K + x), t0: hit('pad', t), dur: 8, attack: 1.8, release: 2.6,
            gain: 0.2 * swell('pad', t, -2, 1, 5.3, 8.9), lo: 600, hi: 1250, period: 16, phase: j * 1.1, r: rp,
          }));
          const pool = notes.slice(1).map((x) => fold(K + x + 12, 60, 81)).sort((a, b) => a - b);
          pool.push(pool[0] + 12);
          for (let s = 0; s < 64; s++) {
            let ix = pattern[s % 16];
            if (ix < 0) continue;
            if (ra() < 0.06) ix = Math.min(4, ix + 1);
            const ts = t + s * 2 * PU, lift = swell('lift', ts, -4, 0.5, 6.1, 9.7);
            pluck(bus.arp, {
              f: hz(pool[ix]), t0: hit('arp', ts), pan: 0.5 + (ix - 2) * 0.14,
              v: velocity[s % 8] * (1 + 0.12 * Math.sin(TAU * s / 64)) * (0.94 + 0.12 * ra()),
              base: 520, amt: 3000 * lift, fd: 0.07, dec: 0.13 + 0.05 * lift,
              gain: 0.42 * fill * swell('arp', ts, -5, -1, 4.7, 7.9),
            });
          }
          const low = hz(fold(K + root - 12, 33, 44));
          for (let s = 0; s < 32; s++) {
            tone(bus.bass, { f: low, t0: hit('bass', t + s * 4 * PU), attack: 0.012, dec: 0.16, h: 0.22, gain: 0.5 * (s % 2 ? 1 : 0.62) });
          }
          for (let s = 0; s < 16; s++) {
            const ts = t + s * 8 * PU;
            tone(bus.kick, { f: 47, f2: 98, fd: 0.028, t0: hit('kick', ts), attack: 0.004, dec: 0.1, gain: 0.7 });
            noiseHit(bus.hat, { t0: hit('hat', ts + 4 * PU), f: 5200, dec: 0.03, gain: swell('hat', ts, -8, 0, 3.9, 7.1), r: rh, pan: 0.6 });
            if (s % 4 === 3) noiseHit(bus.hat, { t0: hit('hat', ts + 6 * PU), f: 4300, dec: 0.02, gain: 0.4, r: rh, pan: 0.35 });
          }
        });
        // Dotted-eighth ping-pong echo of the arpeggio.
        const d = 6 * PU, k = 1 - Math.exp(-TAU * 1700 / SR), { l, r } = bus.echo;
        let a = 0, b = 0;
        for (let i = d; i < n; i++) {
          a += k * (0.21 * (bus.arp.l[i - d] + bus.arp.r[i - d]) + 0.4 * r[i - d] - a); l[i] = a;
          b += k * (0.8 * l[i - d] - b); r[i] = b;
        }
      },
    },

    lamplight: {
      bpm: 80, pulses: 384, tail: 4, key: 53, trim: 1.3, binauralHz: 175, recorded: true,
      reverb: { seconds: 1.3, bright: 4200, returnDb: -7 },
      chords: {
        I: [0, [4, 7, 11, 14]], ii: [2, [5, 9, 12, 16]], iii: [4, [2, 7, 11, 14]], IV: [5, [4, 7, 9, 12]],
        V: [7, [5, 9, 12, 14]], vi: [9, [0, 4, 7, 11]],
      },
      progressions: ['IV iii ii I', 'I vi ii V', 'ii V I vi', 'IV V iii vi'],
      layers: {
        ep: [-9.2, 0.40, 1.2], pad: [-21.7, 0.50, 0], bass: [-1, 0, 3.5], kick: [-5, 0.04, 2], snare: [-3.5, 0.14, 1.5],
        hat: [-11.5, 0.12, 0], bell: [-12, 0.80, 0], bed: [-35, 0, 0],
      },
      // [start pulse, length in pulses, velocity] within a 96-pulse chord
      patterns: [
        [[0, 20, 0.8], [28, 14, 0.5], [48, 18, 0.7], [68, 10, 0.42], [80, 12, 0.5]],
        [[0, 40, 0.8], [44, 10, 0.45], [56, 20, 0.6], [80, 12, 0.5]],
        [[0, 18, 0.75], [20, 20, 0.5], [48, 30, 0.72], [84, 10, 0.42]],
      ],
      compose({ chords, K, bus, rand, swell, hit, L, pattern, pack }) {
        // [start pulse, semitones above the root, velocity, length in pulses]
        const bassline = [[0, 0, 1, 19], [20, 0, 0.5, 4], [24, 7, 0.8, 18], [44, 0, 0.45, 4], [48, 0, 0.95, 22], [72, 12, 0.6, 20]];
        const { ep, bass, kick, snare, hat, bell } = pack.index;
        const re = rand('ep'), rp = rand('pad'), rd = rand('drums'), rb = rand('bell'), rs = rand('bass');
        const last = {};
        const late = (r, ms) => Math.floor(r() * ms * SR / 1000); // loose timing: up to a few ms behind the beat
        const take = (name, items, r) => last[name] = different(items, r, last[name]);
        bed(bus.bed, { len: L, fade: 2, lp: 2200, r: rand('bed') });
        chords.forEach(([root, offsets], c) => {
          const t = c * 96 * PU, notes = offsets.map((x) => K + x);
          notes.forEach((x, j) => pad(bus.pad, {
            wave: WAVES.pad, f: hz(x), t0: hit('pad', t), dur: 6, attack: 1.4, release: 2,
            gain: 0.2 * swell('pad', t, -4, 1, 5.1, 8.3), lo: 450, hi: 900, period: 12, phase: j * 1.1, r: rp,
          }));
          for (const [start, len, v] of pattern) {
            const push = late(re, 4);
            notes.forEach((x, j) => {
              if (v < 0.5 && j === 0) return; // light touches leave out the lowest note
              const touch = v * (0.86 + 0.24 * re()), layer = touch < 0.5 ? 0 : touch < 0.72 ? 1 : 2;
              const item = last[j] = choose(ep.filter((e) => e.layers.includes(layer)), x, 3.5, re, last[j]);
              play(bus.ep, pack, item, {
                // A few cents of slow drift, like a tape machine
                t0: hit('ep', t + start * PU, push + j * 72), midi: x + 0.04 * Math.sin(TAU * 0.3 * (t / SR + start / 16)),
                gain: touch, pan: 0.5 + (j - 1.5) * 0.1, dur: len * PU / SR,
              });
            });
          }
          const low = fold(K + root - 12, 33, 44);
          for (const [start, up, v, len] of bassline) {
            const midi = fold(low + up, 33, 50), item = last.bass = choose(bass, midi, 1.4, rs, last.bass);
            play(bus.bass, pack, item, { t0: hit('bass', t + start * PU, late(rs, 5)), midi, gain: v * (0.92 + 0.16 * rs()), dur: len * PU / SR, damp: 0.05 });
          }
          for (let bar = 0; bar < 2; bar++) {
            const tb = t + bar * 48 * PU;
            for (const p of [0, bar ? 20 : 32]) {
              const item = take('kick', kick.filter((x) => x.layer === (p ? 1 : 2)), rd);
              play(bus.kick, pack, item, { t0: hit('kick', tb + p * PU, late(rd, 2)), gain: p ? 0.8 : 1 });
            }
            for (const p of [12, 36]) {
              const strength = rd() < 0.5 ? 1 : 2, item = take('snare', snare.filter((x) => x.layer === strength), rd);
              play(bus.snare, pack, item, { t0: hit('snare', tb + p * PU, 96 + late(rd, 5)), gain: 0.9 + 0.2 * rd(), pan: 0.46 });
            }
            for (let beat = 0; beat < 4; beat++) {
              for (const [p, v] of [[0, 0.6], [8, 1]]) {
                const strength = v < 1 ? 0 : 1 + Math.floor(rd() * 2);
                const item = take('hat', hat.filter((x) => x.layer === strength), rd);
                play(bus.hat, pack, item, {
                  t0: hit('hat', tb + (beat * 12 + p) * PU, late(rd, 5)), pan: 0.62,
                  gain: v * swell('hat', tb, -6, 0, 3.7, 6.3) * (0.8 + 0.3 * rd()),
                });
              }
            }
          }
          if (rb() < 0.5) {
            let step = 1 + Math.floor(rb() * 2);
            for (const p of [60, 68, 84]) {
              if (rb() >= 0.75) continue;
              const midi = notes[step] + 12, item = last.bell = choose(bell, midi, 2.6, rb, last.bell);
              play(bus.bell, pack, item, { t0: hit('bell', t + p * PU, late(rb, 5)), midi, gain: 0.8 + 0.3 * rb(), pan: 0.62 });
              step = Math.max(0, Math.min(3, step + (rb() < 0.5 ? -1 : 1)));
            }
          }
        });
      },
    },

    tidewater: {
      bpm: 60, pulses: 512, tail: 8, key: 48, trim: -4.5, binauralHz: 262,
      reverb: { seconds: 5.5, bright: 4500, returnDb: -3 },
      chords: {
        I: [0, [0, 7, 14, 16, 19]], ii: [2, [2, 9, 12, 16, 19]], IV: [5, [5, 12, 16, 19, 21]],
        V: [7, [-5, 2, 9, 12, 14]], vi: [9, [-3, 4, 11, 14, 16]],
      },
      progressions: ['I IV', 'vi IV', 'I ii', 'IV V', 'vi V', 'I V'],
      layers: {
        pad: [-10, 0.60, 1.4], air: [-11.5, 0.50, 0], mallet: [-5.2, 0.90, 0], sub: [-13.7, 0, 0], bed: [-33, 0, 0],
      },
      patterns: [null],
      compose({ chords, K, bus, rand, swell, hit, L }) {
        const rp = rand('pad'), ra = rand('air'), rm = rand('mallet');
        bed(bus.bed, { len: L, fade: 3, lp: 1800, r: rand('bed') });
        chords.forEach(([root, notes], c) => {
          const t = c * 256 * PU;
          notes.forEach((x, j) => {
            pad(bus.pad, {
              wave: WAVES.pad, f: hz(K + x), t0: hit('pad', t), dur: 16, attack: 5, release: 6,
              gain: 0.2 * swell('pad', t, -2, 1, 4.1, 6.7), lo: 420, hi: 980, period: 21, phase: j * 1.1, r: rp,
            });
            air(bus.air, {
              f: hz(fold(K + x + 12, 60, 82)), t0: hit('air', t), dur: 16, attack: 6, release: 6,
              gain: swell('air' + j, t, -7, -1, 3.3, 5.9), r: ra,
            });
          });
          pad(bus.sub, {
            wave: WAVES.soft, f: hz(fold(K + root - 12, 33, 44)), t0: hit('sub', t), dur: 16, attack: 4, release: 4.5,
            gain: 0.3, lo: 300, hi: 300, period: 9, phase: 0, r: rp,
          });
          const pool = notes.map((x) => fold(K + x + 12, 62, 81)).sort((a, b) => a - b);
          // Where the notes fall is random; how many there are is not, so the loudness stays even.
          const steps = [];
          for (let s = 0; s < 32; s += 4) steps.push(s + 2 * Math.floor(rm() * 2));
          for (let s = 0; s < 32; s += 8) steps.push(s + 1 + 2 * Math.floor(rm() * 4));
          let at = 2;
          for (const s of steps.sort((a, b) => a - b)) {
            at = Math.max(0, Math.min(4, at + Math.round(rm() * 4 - 2)));
            const v = 0.45 + 0.3 * rm(), f = hz(pool[at]), pan = 0.25 + 0.5 * rm(), t0 = hit('mallet', t + s * 8 * PU);
            tone(bus.mallet, { f, t0, attack: 0.014, dec: 0.75, gain: 0.3 * v, pan });
            tone(bus.mallet, { f: f * 2.003, t0, attack: 0.010, dec: 0.3, gain: 0.06 * v, pan });
            tone(bus.mallet, { f: f * 3.98, t0, attack: 0.006, dec: 0.06, gain: 0.03 * v, pan });
          }
        });
      },
    },
  };

  // Chosen per pair of sections, never the same progression twice running.
  function progressionIndex(sound, seed, k) {
    const count = SOUNDS[sound].progressions.length;
    let prev = -1;
    for (let pair = 0; pair <= k >> 1; pair++) {
      let x = Math.floor(rng(hash(seed, sound, 'progression', pair))() * count);
      if (x === prev) x = (x + 1) % count;
      prev = x;
    }
    return prev;
  }

  function render(sound, seed, k) {
    const S = SOUNDS[sound], L = S.pulses * PU, n = L + S.tail * SR;
    if (S.recorded && !packs[sound]) throw new Error(`The recordings for ${sound} are not loaded.`);
    const stereo = () => ({ l: new Float32Array(n), r: new Float32Array(n) });
    const bus = {}, events = [];
    for (const name in S.layers) bus[name] = stereo();

    // Slow level curve, continuous across sections. Returns linear gain.
    const swell = (name, t, lo, hi, p1, p2) => {
      const r = rng(hash(seed, sound, 'swell', name)), a = r() * TAU, b = r() * TAU, u = k + t / L;
      return db(lo + (hi - lo) * (0.5 + 0.25 * Math.sin(TAU * u / p1 + a) + 0.25 * Math.sin(TAU * u / p2 + b)));
    };
    const hit = (layer, frame, strum = 0) => { events.push([layer, frame, strum]); return frame + strum; };
    const pick = rng(hash(seed, sound, 'pattern', k >> 1))();

    S.compose({
      chords: S.progressions[progressionIndex(sound, seed, k)].split(' ').map((c) => S.chords[c]),
      K: S.key + KEYS[Math.floor(k / SECTIONS_PER_KEY) % KEYS.length],
      pattern: S.patterns[Math.floor(pick * S.patterns.length)],
      rand: (name) => rng(hash(seed, sound, k, name)),
      bus, swell, hit, L, n, pack: packs[sound],
    });

    const dry = stereo(), send = stereo();
    for (const name in S.layers) {
      const [level, wet, drive] = S.layers[name], g = db(level + S.trim);
      for (const ch of ['l', 'r']) {
        const x = bus[name][ch], d = dry[ch], w = send[ch];
        for (let i = 0; i < n; i++) {
          const y = (drive ? Math.tanh(drive * x[i]) / drive : x[i]) * g;
          d[i] += y; w[i] += y * wet;
        }
      }
    }
    return { dry, wet: reverb(sound, send), n, L, events };
  }

  return { SR, PU, SOUNDS, load, render, convolve, rng, db, sc };
}

if (typeof module !== 'undefined') module.exports = synthFactory;
