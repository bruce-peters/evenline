// Live playback: queues rendered sections on the audio clock and applies the 16 Hz pulse.
//
// All positions are integer frames. Every section, and the pulse itself, starts on one grid of
// 3000-frame pulses counted from T0, so nothing can drift apart however long a session runs.
(function () {
  'use strict';
  const E = window.Evenline = window.Evenline || {};
  const { SR, PU, SOUNDS } = E.synth;

  const TAPS = 2049, DELAY = (TAPS - 1) / 2; // the band filter is linear-phase and delays by DELAY frames
  const QUEUE_SECONDS = 90; // longer than a browser's once-a-minute background timer
  const FADE_OUT = 20;

  // Standard AM index: gain inside the band swings between 1 - m and 1 + m.
  const PULSE = E.PULSE = { off: 0, low: 0.20, medium: 0.40, high: 0.65 };

  // First pulse on T0's grid that is at or after `frame`.
  const onGrid = E.onGrid = (T0, frame) => T0 + Math.ceil((frame - T0) / PU) * PU;

  // ---------- The pulse: out = x + [k(1 + m cos) - 1] * band(x) ----------

  E.bandFilter = function () { // 200 Hz - 1 kHz windowed sinc
    const h = new Float32Array(TAPS), f1 = 200 / SR, f2 = 1000 / SR;
    for (let i = 0; i < TAPS; i++) {
      const n = i - DELAY, w = 0.42 - 0.5 * Math.cos(2 * Math.PI * i / (TAPS - 1)) + 0.08 * Math.cos(4 * Math.PI * i / (TAPS - 1));
      h[i] = w * (n === 0 ? 2 * (f2 - f1) : (Math.sin(2 * Math.PI * f2 * n) - Math.sin(2 * Math.PI * f1 * n)) / (Math.PI * n));
    }
    return h;
  };

  // Works on live and offline contexts, so the tests measure exactly what you hear.
  E.buildPulsePath = function (ctx, input, T0) {
    const output = new GainNode(ctx);
    input.connect(new DelayNode(ctx, { delayTime: DELAY / SR, maxDelayTime: 1 })).connect(output);

    const taps = ctx.createBuffer(1, TAPS, SR);
    taps.copyToChannel(E.bandFilter(), 0);
    const vca = new GainNode(ctx, { gain: 0 });
    input.connect(new ConvolverNode(ctx, { disableNormalization: true, buffer: taps })).connect(vca).connect(output);

    const cycle = ctx.createBuffer(1, PU, SR), d = cycle.getChannelData(0);
    for (let i = 0; i < PU; i++) d[i] = Math.cos(2 * Math.PI * i / PU);
    const lfo = new AudioBufferSourceNode(ctx, { buffer: cycle, loop: true });
    const depth = new GainNode(ctx, { gain: 0 });
    lfo.connect(depth).connect(vca.gain);
    lfo.start((T0 + DELAY) / SR); // peaks land on the beat after the filter's delay

    return {
      output,
      setDepth(m, when, tau) {
        const k = 1 / Math.sqrt(1 + m * m / 2); // keeps loudness equal at every depth
        vca.gain.setTargetAtTime(m ? k - 1 : 0, when, tau);
        depth.gain.setTargetAtTime(k * m, when, tau);
      },
    };
  };

  E.ceilingCurve = function () { // straight line to 0.8, then rounds off
    const c = new Float32Array(4097);
    for (let i = 0; i < c.length; i++) {
      const x = i / 2048 - 1, a = Math.abs(x);
      c[i] = a <= 0.8 ? x : Math.sign(x) * (0.8 + 0.12 * Math.tanh((a - 0.8) / 0.12));
    }
    return c;
  };

  // ---------- Engine ----------

  E.createEngine = function (settings, onChange) {
    const params = new URLSearchParams(location.search);
    const newSeed = () => Number(params.get('seed')) || Math.floor(Math.random() * 2 ** 31);

    const engine = {
      status: 'preparing', // preparing | ready | starting | playing | paused | interrupted | finished | failed
      changingTo: null, error: '', notice: '', history: [], marks: [],
      stats: { underruns: 0, lowestQueue: Infinity, sections: 0, offGrid: 0 },
    };
    let ctx = null, T0 = 0, nodes = null, deck = null, busy = false;
    let sessionStart = 0, preload = null, changeToken = 0, suspendTimer = 0;

    const nowFrame = () => Math.round(ctx.currentTime * SR);
    const set = (status) => { engine.status = status; onChange(); };
    const fail = (err) => { console.error(err); engine.error = String(err && err.message || err); set('failed'); };

    engine.elapsed = () => (ctx && sessionStart ? Math.max(0, ctx.currentTime - sessionStart / SR) : 0);
    engine.duration = () => (settings.timer ? Math.max(settings.timer * 60, endsAt) : Infinity);
    let endsAt = 0; // seconds into the session; only above timer*60 when the timer was shortened late
    const endTime = () => sessionStart / SR + engine.duration();

    // ---------- Setup ----------

    function prepare(sound) {
      if (preload && preload.sound === sound) return preload;
      const p = preload = { sound, seed: newSeed() };
      p.promise = E.renderSection(sound, p.seed, 0, () => p === preload);
      return p;
    }

    engine.prepare = async function () {
      const p = prepare(settings.sound);
      if (!['finished', 'failed'].includes(engine.status)) set('preparing');
      try {
        await p.promise;
        if (p === preload && engine.status === 'preparing') set('ready');
      } catch (err) { fail(err); }
    };

    function buildGraph() {
      ctx = new AudioContext({ sampleRate: SR, latencyHint: 'playback' });
      if (ctx.sampleRate !== SR) throw new Error('This browser would not open audio at 48 kHz.');
      T0 = Math.ceil((ctx.currentTime + 0.1) * SR / PU) * PU;
      const gain = (v) => new GainNode(ctx, { gain: v });
      const music = gain(1), session = gain(0), volume = gain(settings.volume ** 2), gate = gain(1), bin = gain(0);
      const pulse = E.buildPulsePath(ctx, music, T0);
      pulse.output.connect(session);
      bin.connect(session);
      session.connect(new WaveShaperNode(ctx, { curve: E.ceilingCurve() })).connect(volume).connect(gate).connect(ctx.destination);
      nodes = { music, session, volume, gate, bin, pulse };
      ctx.onstatechange = () => {
        if (ctx.state !== 'running' && engine.status === 'playing') set('interrupted');
        else if (ctx.state === 'running' && engine.status === 'interrupted') set('playing');
      };
    }

    // ---------- Decks: one per sound being heard ----------

    function startDeck(sound, seed, first, fadeIn) {
      const f = onGrid(T0, nowFrame() + 0.2 * SR), at = f / SR;
      const d = { sound, seed, k: 0, endFrame: f, sources: new Set(), out: new GainNode(ctx, { gain: fadeIn ? 0 : 1 }), binOut: new GainNode(ctx, { gain: fadeIn ? 0 : 1 }) };
      d.out.connect(nodes.music);
      d.binOut.connect(nodes.bin);

      // Whole-number frequencies make a one-second loop seamless.
      const loop = ctx.createBuffer(2, SR, SR), hz = SOUNDS[sound].binauralHz;
      [hz, hz + 16].forEach((freq, c) => {
        const x = loop.getChannelData(c);
        for (let i = 0; i < SR; i++) x[i] = Math.sin(2 * Math.PI * freq * i / SR);
      });
      d.binaural = new AudioBufferSourceNode(ctx, { buffer: loop, loop: true });
      d.binaural.connect(d.binOut);
      d.binaural.start((f + DELAY) / SR);

      if (fadeIn) for (const g of [d.out, d.binOut]) g.gain.setTargetAtTime(1, at, 1);
      queue(d, first, f);
      return { d, f };
    }

    function stopDeck(d, when) {
      for (const s of d.sources) s.stop(when);
      d.binaural.stop(when);
      setTimeout(() => { d.out.disconnect(); d.binOut.disconnect(); d.sources.clear(); }, Math.max(0, when - ctx.currentTime) * 1000 + 1000);
    }

    function queue(d, section, f, fadeIn) {
      const source = new AudioBufferSourceNode(ctx, { buffer: section.buffer });
      if (fadeIn) {
        const g = new GainNode(ctx, { gain: 0 });
        g.gain.setTargetAtTime(1, f / SR, 0.3);
        source.connect(g).connect(d.out);
      } else source.connect(d.out);
      source.start(f / SR);
      source.onended = () => { d.sources.delete(source); pump(); };
      d.sources.add(source);
      d.endFrame = f + section.L;
      d.k++;

      engine.stats.sections++;
      if ((f - T0) % PU !== 0) engine.stats.offGrid++;
      section.levels.forEach((level, i) => engine.history.push({ t: (f - sessionStart) / SR + (i + 1) * section.levelSeconds, level }));
    }

    async function pump() {
      if (busy || !deck || !['playing', 'paused', 'interrupted'].includes(engine.status)) return;
      const limit = () => Math.min(nowFrame() + QUEUE_SECONDS * SR, (endTime() + 1) * SR);
      busy = true;
      try {
        if (deck.k > 3 && endTime() * SR > deck.endFrame) {
          engine.stats.lowestQueue = Math.min(engine.stats.lowestQueue, (deck.endFrame - nowFrame()) / SR);
        }
        while (deck && deck.endFrame < limit()) {
          const d = deck, section = await E.renderSection(d.sound, d.seed, d.k, () => d === deck);
          if (d !== deck) break; // the sound changed while this was rendering
          let f = d.endFrame, late = f < nowFrame() + 0.2 * SR;
          if (late) { f = onGrid(T0, nowFrame() + 0.5 * SR); engine.stats.underruns++; }
          queue(d, section, f, late);
        }
      } catch (err) { if (deck) { stopDeck(deck, ctx.currentTime + 0.1); deck = null; } fail(err); }
      finally { busy = false; }
    }

    // ---------- Session ----------

    async function begin() {
      set('starting');
      try {
        if (!ctx) buildGraph(); // straight away, while the click still counts as permission to play
        const p = prepare(settings.sound), first = await p.promise;
        const ok = await Promise.race([ctx.resume().then(() => true), new Promise((r) => setTimeout(r, 5000))]);
        if (!ok) throw new Error('The browser did not start audio. Check that an output device is connected.');
        if (p !== preload) return begin(); // a different sound was picked meanwhile
        preload = null;

        const now = ctx.currentTime;
        engine.history = []; engine.marks = []; endsAt = 0;
        sessionStart = onGrid(T0, nowFrame() + 0.2 * SR);
        nodes.gate.gain.setTargetAtTime(1, now, 0.01);
        nodes.pulse.setDepth(0, now, 0.01);
        nodes.pulse.setDepth(PULSE[settings.pulse], sessionStart / SR, 10); // eases in over about 30 s
        nodes.bin.gain.setTargetAtTime(settings.binaural ? 0.025 : 0, now, 0.01);
        deck = startDeck(p.sound, p.seed, first, false).d;
        scheduleEnd(1);
        set('playing');
        pump();
      } catch (err) { fail(err); }
    }

    function scheduleEnd(tau) {
      const g = nodes.session.gain, now = ctx.currentTime;
      g.cancelScheduledValues(now);
      g.setTargetAtTime(1, now, tau);
      if (!settings.timer) return;
      g.setTargetAtTime(0, Math.max(now, endTime() - FADE_OUT), 4);
      g.setTargetAtTime(0, endTime() - 0.6, 0.08);
    }

    function finish() {
      if (deck) stopDeck(deck, ctx.currentTime);
      deck = null; changeToken++; engine.changingTo = null;
      set('finished');
      ctx.suspend();
      engine.prepare();
    }

    engine.toggle = async function () {
      if (['ready', 'finished'].includes(engine.status)) return begin();
      if (engine.status === 'failed') { preload = null; return begin(); }
      if (engine.status === 'playing') {
        nodes.gate.gain.setTargetAtTime(0, ctx.currentTime, 0.08);
        suspendTimer = setTimeout(() => ctx.suspend(), 500);
        return set('paused');
      }
      if (engine.status === 'paused' || engine.status === 'interrupted') {
        clearTimeout(suspendTimer);
        try { await ctx.resume(); } catch (err) { return fail(err); }
        nodes.gate.gain.setTargetAtTime(1, ctx.currentTime, 0.25);
        set('playing');
        pump();
      }
    };

    engine.isFinishing = () => engine.status === 'playing' && engine.elapsed() > engine.duration() - FADE_OUT;

    // ---------- Settings. Live gains only ever move with setTargetAtTime, so nothing clicks ----------

    const live = () => !!deck;
    const mark = (kind, text) => { if (live()) engine.marks.push({ t: engine.elapsed(), kind, text }); };

    engine.setPulse = function (level, label) {
      settings.pulse = level;
      if (live()) nodes.pulse.setDepth(PULSE[level], ctx.currentTime, 0.5);
      mark('pulse', label);
      onChange();
    };
    engine.setVolume = function (v) {
      settings.volume = v;
      if (ctx) nodes.volume.gain.setTargetAtTime(v * v, ctx.currentTime, 0.03);
    };
    engine.setBinaural = function (on) {
      settings.binaural = on;
      if (live()) nodes.bin.gain.setTargetAtTime(on ? 0.025 : 0, ctx.currentTime, 1);
      mark('binaural', on ? 'Binaural on' : 'Binaural off');
      onChange();
    };
    engine.setTimer = function (minutes) {
      settings.timer = minutes;
      endsAt = 0;
      if (live()) {
        if (minutes && engine.elapsed() > minutes * 60 - FADE_OUT) endsAt = engine.elapsed() + FADE_OUT;
        scheduleEnd(0.5);
        pump();
      }
      onChange();
    };
    engine.setSound = async function (sound, label) {
      settings.sound = sound;
      const token = ++changeToken;
      engine.notice = '';
      if (!live()) { if (engine.status !== 'starting') engine.prepare(); else prepare(sound); return; }
      engine.changingTo = sound === deck.sound ? null : sound;
      onChange();
      if (!engine.changingTo) return;
      try {
        const seed = newSeed(), first = await E.renderSection(sound, seed, 0, () => token === changeToken && !!deck);
        if (token !== changeToken || !deck) return; // something else was picked, or the session ended
        const old = deck, { d, f } = startDeckAt(sound, seed, first);
        for (const g of [old.out, old.binOut]) g.gain.setTargetAtTime(0, f / SR, 2);
        stopDeck(old, f / SR + 14);
        deck = d;
        engine.changingTo = null;
        mark('sound', label);
        onChange();
        pump();
      } catch (err) { // keep playing what we have
        if (token !== changeToken || !deck) return;
        console.error(err);
        engine.changingTo = null;
        settings.sound = deck.sound;
        engine.notice = `Could not change sound: ${err.message}`;
        onChange();
      }
    };
    function startDeckAt(sound, seed, first) {
      const cut = engine.elapsed(); // the old sound's future no longer belongs on the chart
      engine.history = engine.history.filter((p) => p.t <= cut);
      return startDeck(sound, seed, first, true);
    }

    // ---------- Clock ----------

    engine.tick = function () {
      if (engine.status === 'playing' && settings.timer && engine.elapsed() >= engine.duration()) return finish();
      pump();
      onChange();
    };
    E.onTick = engine.tick;
    document.addEventListener('visibilitychange', engine.tick);
    engine.queued = () => (deck ? (deck.endFrame - nowFrame()) / SR : 0);
    return engine;
  };
})();
