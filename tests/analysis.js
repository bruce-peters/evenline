// Measurement helpers. Independent of the engine apart from the band filter it shares with the pulse path.
const Analysis = (function () {
  'use strict';
  const SR = 48000, HOP = 375, DELAY = 1024; // 128 envelope frames per second

  function fft(re, im) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
      let b = n >> 1;
      for (; j & b; b >>= 1) j ^= b;
      j ^= b;
      if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const a = -2 * Math.PI / len;
      for (let i = 0; i < n; i += len) {
        for (let k = 0; k < len / 2; k++) {
          const c = Math.cos(a * k), s = Math.sin(a * k), p = i + k, q = p + len / 2;
          const x = re[q] * c - im[q] * s, y = re[q] * s + im[q] * c;
          re[q] = re[p] - x; im[q] = im[p] - y; re[p] += x; im[p] += y;
        }
      }
    }
  }

  function power(x, N = 8192) { // averaged Hann spectrum; returns power per bin
    const p = new Float64Array(N / 2);
    for (let s = 0; s + N <= x.length; s += N) {
      const re = new Float64Array(N), im = new Float64Array(N);
      for (let i = 0; i < N; i++) re[i] = x[s + i] * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / N));
      fft(re, im);
      for (let i = 1; i < N / 2; i++) p[i] += re[i] ** 2 + im[i] ** 2;
    }
    return p;
  }

  function kWeight(x) {
    const y = new Float64Array(x.length);
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0, z1 = 0, z2 = 0;
    for (let i = 0; i < x.length; i++) {
      const v = 1.53512485958697 * x[i] - 2.69169618940638 * x1 + 1.19839281085285 * x2 + 1.69065929318241 * y1 - 0.73248077421585 * y2;
      const z = v - 2 * y1 + y2 + 1.99004745483398 * z1 - 0.99007225036621 * z2;
      x2 = x1; x1 = x[i]; y2 = y1; y1 = v; z2 = z1; z1 = z; y[i] = z;
    }
    return y;
  }
  const toLufs = (e) => -0.691 + 10 * Math.log10(e + 1e-20);
  function loudness(channels, from, to) {
    let e = 0;
    for (const c of channels) for (const v of kWeight(c.subarray(from, to))) e += v * v;
    return toLufs(e / (to - from));
  }
  // Largest jump of a 100 ms level above the surrounding 3 s median.
  function salience(channels, from, to) {
    const w = channels.map((c) => kWeight(c.subarray(from, to))), q = [];
    for (let s = 0; s + 4800 <= to - from; s += 2400) {
      let e = 0;
      for (const c of w) for (let i = s; i < s + 4800; i++) e += c[i] * c[i];
      q.push(toLufs(e / 4800));
    }
    return Math.max(...q.map((v, i) => { const near = q.slice(Math.max(0, i - 30), i + 30).sort((a, b) => a - b); return v - near[near.length >> 1]; }));
  }
  const peak = (channels) => { let p = 0; for (const c of channels) for (const v of c) p = Math.max(p, Math.abs(v)); return 20 * Math.log10(p); };

  // Envelope of the 200 Hz - 1 kHz band (or of everything, with band = false).
  async function envelope(buffer, from, seconds, band = true) {
    let x = buffer.getChannelData(0);
    if (band) {
      const c = new OfflineAudioContext(1, buffer.length, SR), taps = Evenline.bandFilter();
      const ir = c.createBuffer(1, taps.length, SR); ir.copyToChannel(taps, 0);
      const s = new AudioBufferSourceNode(c, { buffer });
      s.connect(new ConvolverNode(c, { disableNormalization: true, buffer: ir })).connect(c.destination); s.start(0);
      x = (await c.startRendering()).getChannelData(0); from += DELAY;
    }
    const e = new Float64Array(seconds * SR / HOP);
    for (let i = 0; i < e.length; i++) { let q = 0; for (let j = 0; j < HOP; j++) q += x[from + i * HOP + j] ** 2; e[i] = Math.sqrt(q / HOP); }
    return e;
  }
  // Complex envelope line at f Hz, relative to the mean level: [cos part, sin part].
  function line(e, f) {
    const n = e.length, mean = e.reduce((a, b) => a + b) / n;
    let c = 0, s = 0, w = 0;
    for (let i = 0; i < n; i++) {
      const h = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / n), t = (i + 0.5) * HOP / SR;
      w += h; c += h * (e[i] - mean) * Math.cos(2 * Math.PI * f * t); s += h * (e[i] - mean) * Math.sin(2 * Math.PI * f * t);
    }
    // Averaging over each HOP-long frame lowers a line by a known amount (2.5% at 16 Hz). Undo it.
    const x = Math.PI * f * HOP / SR, g = 2 / w / mean / (Math.sin(x) / x);
    return [c * g, s * g];
  }
  function strongest(e) { // strongest envelope rate between 1 and 60 Hz, in 0.05 Hz steps
    let best = 0, at = 0;
    for (let f = 1; f <= 60; f += 0.05) { const a = Math.hypot(...line(e, f)); if (a > best) { best = a; at = f; } }
    return at;
  }
  return { SR, DELAY, power, loudness, salience, peak, envelope, line, strongest };
})();
