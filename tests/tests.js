// Runs the real synth, renderer and pulse path offline and measures the result.
(async function () {
  'use strict';
  const { SR, DELAY, power, loudness, salience, peak, envelope, line, strongest } = Analysis;
  const E = Evenline, { PU } = E.synth, T0 = 2 * PU;
  const rows = document.getElementById('rows');
  let failed = 0;

  function report(name, ok, measured, needed) {
    if (!ok) failed++;
    const tr = rows.insertRow();
    [ok ? 'PASS' : 'FAIL', name, measured, needed].forEach((text) => { tr.insertCell().textContent = text; });
    if (!ok) tr.cells[0].className = 'fail';
  }
  const channels = (b) => [...Array(b.numberOfChannels).keys()].map((c) => b.getChannelData(c));
  const f = (x, d = 3) => x.toFixed(d);

  async function throughPulse(buffer, m, change) {
    const ctx = new OfflineAudioContext(buffer.numberOfChannels, buffer.length, SR);
    const source = new AudioBufferSourceNode(ctx, { buffer });
    const path = E.buildPulsePath(ctx, source, T0);
    path.output.connect(ctx.destination);
    path.setDepth(m, 0, 1e-4);
    if (change) path.setDepth(change.m, change.at, change.tau);
    source.start(0);
    return ctx.startRendering();
  }
  function signal(seconds, fn) {
    const b = new AudioBuffer({ length: seconds * SR, sampleRate: SR, numberOfChannels: 1 }), d = b.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = fn(i);
    return b;
  }
  const sine = (hz, seconds = 12) => signal(seconds, (i) => 0.2 * Math.sin(2 * Math.PI * hz * i / SR));
  const START = T0 + 2 * SR + DELAY; // on the grid, after settling, allowing for the path's delay

  try {
    // 1. Off changes nothing
    {
      const r = E.synth.rng(1), x = signal(5, () => r() - 0.5), y = (await throughPulse(x, 0)).getChannelData(0), d = x.getChannelData(0);
      let worst = 0;
      for (let i = SR; i < y.length; i++) worst = Math.max(worst, Math.abs(y[i] - d[i - DELAY]));
      report('1. Pulse Off leaves the sound untouched', worst < 3.2e-5, worst ? f(20 * Math.log10(worst), 0) + ' dB' : 'identical', 'below -90 dB');
    }
    // 2 & 3. Steady tones inside and outside the band
    for (const [name, m] of Object.entries(E.PULSE)) {
      if (!m) continue;
      const got = [], rates = [], overtones = [];
      for (const hz of [300, 500, 900]) {
        const e = await envelope(await throughPulse(sine(hz), m), START, 8, false);
        got.push(Math.hypot(...line(e, 16))); rates.push(strongest(e)); overtones.push(Math.hypot(...line(e, 32)), Math.hypot(...line(e, 48)));
      }
      report(`2. ${name}: depth inside the band (300, 500, 900 Hz)`, got.every((g) => Math.abs(g - m) < 0.02), got.map((g) => f(g)).join(', '), `${m} ± 0.02`);
      report(`2. ${name}: strongest rate, and 32/48 Hz overtones`, rates.every((x) => Math.abs(x - 16) <= 0.1) && Math.max(...overtones) <= 0.01, `${rates.map((x) => f(x, 2)).join(', ')} Hz; ${f(Math.max(...overtones), 4)}`, '16 ± 0.1 Hz; at most 0.01');
    }
    {
      const got = [];
      for (const hz of [100, 150, 1200, 2000]) got.push(Math.hypot(...line(await envelope(await throughPulse(sine(hz), E.PULSE.high), START, 8, false), 16)));
      report('3. High: nothing outside the band (100, 150, 1200, 2000 Hz)', got.every((g) => g <= 0.02), got.map((g) => f(g, 4)).join(', '), 'at most 0.02');
    }
    // 4. Changing level does not click
    {
      const y = (await throughPulse(sine(500), 0, { m: E.PULSE.high, at: 5, tau: 0.5 })).getChannelData(0), p = power(y.slice(4.5 * SR, 6.5 * SR));
      let total = 0, high = 0;
      p.forEach((v, i) => { total += v; if (i * SR / 8192 > 5000) high += v; });
      const level = 10 * Math.log10(high / total + 1e-20) - 17;
      report('4. Off to High in one step: splash above 5 kHz', level <= -80, f(level, 0) + ' dBFS', 'below -80 dBFS');
    }
    // Pulse loop exactness over an hour
    {
      const rate = 8000, n = 500, hours = 3600 * rate, ctx = new OfflineAudioContext(1, hours, rate), b = ctx.createBuffer(1, n, rate);
      b.getChannelData(0)[0] = 1;
      const s = new AudioBufferSourceNode(ctx, { buffer: b, loop: true }); s.connect(ctx.destination); s.start(0);
      const y = (await ctx.startRendering()).getChannelData(0);
      let hits = 0; for (let i = 0; i < hours; i += n) if (y[i] === 1 && y[i + 1] === 0) hits++;
      report('Drift: looped pulse over one hour', hits === 57600, `${hits} of 57600 cycles exact`, 'all');
    }
    // Grid arithmetic over 24 hours of sections, sound changes and pauses
    {
      const r = E.synth.rng(7), sounds = Object.values(E.synth.SOUNDS), end = 24 * 3600 * SR;
      let at = T0, off = 0, count = 0;
      while (at < end) {
        if (r() < 0.1) at = E.onGrid(T0, at + Math.round(r() * 1e6)); // late start or new sound
        if ((at - T0) % PU) off++;
        at += sounds[Math.floor(r() * 3)].pulses * PU; count++;
      }
      report('Drift: section starts over 24 hours', off === 0, `${off} of ${count} off the grid`, '0');
    }
    // 5-13. The music itself
    for (const sound of Object.keys(E.synth.SOUNDS)) {
      const COUNT = 6, parts = [];
      const started = performance.now();
      for (let k = 0; k < COUNT; k++) parts.push(await E.renderSection(sound, 4821, k));
      const seconds = (performance.now() - started) / 1000, L = parts[0].L, total = L * COUNT;
      const mix = new AudioBuffer({ length: T0 + total + 12 * SR, sampleRate: SR, numberOfChannels: 2 });
      parts.forEach((p, k) => { for (let c = 0; c < 2; c++) { const d = mix.getChannelData(c), x = p.buffer.getChannelData(c); for (let i = 0; i < x.length; i++) d[T0 + k * L + i] += x[i]; } });

      const from = T0 + L + DELAY, span = 4 * Math.floor(L / SR / 4) * 2, outputs = {}, lines = {};
      for (const [name, m] of Object.entries(E.PULSE)) { outputs[name] = await throughPulse(mix, m); lines[name] = line(await envelope(outputs[name], from, span), 16); }

      const deltas = {}, phases = [];
      let ok = true;
      for (const [name, m] of Object.entries(E.PULSE)) {
        if (!m) continue;
        const c = lines[name][0] - lines.off[0], s = lines[name][1] - lines.off[1], d = Math.hypot(c, s);
        deltas[name] = d; phases.push(Math.atan2(s, c) / (2 * Math.PI * 16) * 1000);
        if (d < 0.85 * m || d > 1.05 * m) ok = false;
      }
      report(`5. ${sound}: pulse added to the music (On minus Off)`, ok, Object.values(deltas).map((d) => f(d)).join(', '), '0.2, 0.4, 0.65 × 0.85–1.05');
      report(`6. ${sound}: pulse peak against the beat grid`, phases.every((p) => Math.abs(p) <= 2), phases.map((p) => f(p, 2)).join(', ') + ' ms', 'within ±2 ms');

      const loud = Object.values(outputs).map((b) => loudness(channels(b), T0 + 6 * SR, T0 + total));
      report(`7. ${sound}: loudness of each level against Off`, loud.every((v) => Math.abs(v - loud[0]) <= 0.5), loud.map((v) => f(v - loud[0], 2)).join(', ') + ' dB', 'within 0.5 dB');
      const peaks = Object.values(outputs).map((b) => peak(channels(b)));
      report(`8. ${sound}: overall loudness and highest peak`, Math.abs(loud[0] + 21) <= 1 && Math.max(...peaks) <= -2.5, `${f(loud[0], 1)} LUFS, ${f(Math.max(...peaks), 1)} dBFS`, '-21 ± 1 LUFS, at most -2.5 dBFS');

      const x = mix.getChannelData(0), splash = (p) => { let e = 0; for (let i = p; i < p + 480; i++) e += (x[i + 1] - 2 * x[i] + x[i - 1]) ** 2; return 10 * Math.log10(e + 1e-20); };
      const all = []; for (let p = T0 + 6 * SR; p < T0 + total - 480; p += 480) all.push(splash(p));
      all.sort((a, b) => a - b);
      const p99 = all[Math.floor(all.length * 0.99)], worst = Math.max(...[1, 2, 3, 4, 5].map((k) => splash(T0 + k * L - 240)));
      report(`9. ${sound}: section joins`, worst <= p99, `${f(worst - p99, 1)} dB against the 99th percentile`, 'at most 0 dB');

      const jump = salience(channels(mix), T0 + 6 * SR, T0 + total);
      report(`10. ${sound}: biggest sudden jump`, jump <= 9, f(jump, 1) + ' dB', 'at most 9 dB');

      const stray = parts.flatMap((p) => p.events).filter(([, at, strum]) => at % PU !== 0 || strum < 0 || strum > 480);
      report(`12. ${sound}: note onsets within 10 ms of the pulse grid`, stray.length === 0, `${stray.length} stray of ${parts.reduce((a, p) => a + p.events.length, 0)}`, '0');

      const p = power(x); let sum = 0, band = 0;
      p.forEach((v, i) => { const hz = i * SR / 8192; sum += v; if (hz >= 200 && hz <= 1000) band += v; });
      report(`13. ${sound}: share of energy in the pulsed band`, band / sum >= 0.4, f(100 * band / sum, 0) + '%', 'at least 40%');
      report(`Speed. ${sound}: rendering`, total / SR / seconds >= 3, `${f(total / SR / seconds, 1)}× real time (${E.workerMode})`, 'at least 3×');
    }
  } catch (err) { report('Test run', false, String(err.stack || err), 'no errors'); }
  document.getElementById('summary').textContent = failed ? `${failed} failed` : 'All passed';
  document.title = 'done';
})();
