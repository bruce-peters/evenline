// Turns (sound, seed, section number) into a finished stereo AudioBuffer.
// Synthesis and reverb happen in a worker; the final tone filters run in an OfflineAudioContext.
(function () {
  'use strict';
  const E = window.Evenline = window.Evenline || {};
  const synth = E.synth = synthFactory();
  const { SR, SOUNDS, db, sc } = synth;
  const LEVEL_SECONDS = 4;

  // ---------- Worker, with a main-thread fallback ----------

  const waiting = new Map();
  let worker = null, nextId = 0;
  E.onTick = () => {};

  function useMainThread() {
    worker = null;
    E.workerMode = 'main thread';
    for (const job of waiting.values()) job.resolve(synth.render(...job.args));
    waiting.clear();
    setInterval(() => E.onTick(), 1000);
  }
  try {
    const source = `const S = (${synthFactory})();
      onmessage = (e) => {
        const [id, ...args] = e.data;
        if (id === 'load') return S.load(...args);
        try {
          const r = S.render(...args);
          postMessage([id, r], [r.dry.l.buffer, r.dry.r.buffer, r.wet.l.buffer, r.wet.r.buffer]);
        } catch (err) { postMessage([id, null, String(err)]); }
      };
      setInterval(() => postMessage('tick'), 1000);`;
    worker = new Worker(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })));
    E.workerMode = 'worker';
    worker.onmessage = (e) => {
      if (e.data === 'tick') return E.onTick();
      const [id, result, error] = e.data, job = waiting.get(id);
      waiting.delete(id);
      if (!job) return;
      if (result) job.resolve(result); else job.reject(new Error(error));
    };
    worker.onerror = () => { if (worker) useMainThread(); };
  } catch (err) { useMainThread(); }

  function synthesise(...args) {
    if (!worker) return new Promise((r) => setTimeout(r)).then(() => synth.render(...args));
    return new Promise((resolve, reject) => {
      const id = ++nextId;
      waiting.set(id, { resolve, reject, args });
      worker.postMessage([id, ...args]);
    });
  }

  // ---------- Recordings, fetched the first time a sound needs them ----------

  // A script tag rather than fetch(), which browsers block when index.html is opened from disk.
  const base = document.currentScript.src;
  const packs = {};
  function loadRecordings(sound) {
    if (!SOUNDS[sound].recorded) return null;
    return packs[sound] = packs[sound] || fetchPack(sound).catch((err) => { delete packs[sound]; throw err; });
  }
  async function fetchPack(sound) {
    await new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = new URL(`../samples/${sound}.js`, base);
      script.onload = resolve;
      script.onerror = () => reject(new Error('the recordings did not download'));
      document.head.append(script);
      script.remove();
    });
    const { rate, index, mono, stereo } = self.EvenlineSamples[sound];
    delete self.EvenlineSamples[sound];
    const decode = async (text) => {
      const bytes = Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
      const buffer = await new OfflineAudioContext(1, 1, rate).decodeAudioData(bytes.buffer);
      return Array.from({ length: buffer.numberOfChannels }, (_, c) => buffer.getChannelData(c));
    };
    const pack = { rate, index, mono: await decode(mono), stereo: await decode(stereo) };
    if (worker) worker.postMessage(['load', sound, pack]); else synth.load(sound, pack);
  }

  // ---------- K-weighted level every few seconds, for the chart ----------

  function levels(buffer, L) {
    const size = LEVEL_SECONDS * SR, sums = new Float64Array(Math.floor(L / size));
    for (let c = 0; c < buffer.numberOfChannels; c++) {
      const d = buffer.getChannelData(c);
      let x1 = 0, x2 = 0, y1 = 0, y2 = 0, z1 = 0, z2 = 0;
      for (let i = 0; i < sums.length * size; i++) {
        const x = d[i];
        const y = 1.53512485958697 * x - 2.69169618940638 * x1 + 1.19839281085285 * x2 + 1.69065929318241 * y1 - 0.73248077421585 * y2;
        const z = y - 2 * y1 + y2 + 1.99004745483398 * z1 - 0.99007225036621 * z2;
        x2 = x1; x1 = x; y2 = y1; y1 = y; z2 = z1; z1 = z;
        sums[(i / size) | 0] += z * z;
      }
    }
    return Array.from(sums, (s) => -0.691 + 10 * Math.log10(s / size + 1e-12));
  }

  // ---------- One section ----------

  // One at a time, so a section nobody wants any more can be skipped before it costs anything.
  // Resolves to null when `wanted` says no by the time its turn comes.
  let turn = Promise.resolve();
  E.renderSection = function (sound, seed, k, wanted = () => true) {
    const result = turn.then(() => (wanted() ? renderNow(sound, seed, k) : null));
    turn = result.catch(() => {});
    return result;
  };

  async function renderNow(sound, seed, k) {
    await loadRecordings(sound);
    const { dry, wet, n, L, events } = await synthesise(sound, seed, k);
    const ctx = new OfflineAudioContext(2, n, SR);
    const play = ({ l, r }) => {
      const buffer = ctx.createBuffer(2, n, SR);
      buffer.copyToChannel(l, 0); buffer.copyToChannel(r, 1);
      const node = ctx.createBufferSource();
      node.buffer = buffer; node.start(0);
      return node;
    };
    const filter = (type, frequency) => new BiquadFilterNode(ctx, { type, frequency, Q: -3 });
    const out = filter('highpass', 38);
    play(dry).connect(out);
    play(wet).connect(filter('highpass', 180))
      .connect(new GainNode(ctx, { gain: db(SOUNDS[sound].reverb.returnDb) })).connect(out);
    out.connect(filter('lowpass', 7000)).connect(ctx.destination);

    const buffer = await ctx.startRendering(), fade = 0.1 * SR;
    for (let c = 0; c < 2; c++) {
      const d = buffer.getChannelData(c);
      for (let i = 0; i < fade; i++) d[n - 1 - i] *= sc(i / fade);
    }
    return { buffer, L, events, levels: levels(buffer, L), levelSeconds: LEVEL_SECONDS };
  }
})();
