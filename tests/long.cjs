// Composes a long stretch of every sound and checks for bad samples and loudness steps.
//   node tests/long.cjs [sections per seed]
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const COUNT = Number(process.argv[2]) || 24;
const synthFactory = require('../js/synth.js');
const loadPack = require('./load-pack.cjs');

if (isMainThread) {
  const jobs = Object.keys(synthFactory().SOUNDS).flatMap((sound) => [1, 22, 333].map((seed) => ({ sound, seed, COUNT })));
  let failed = 0;
  Promise.all(jobs.map((job) => new Promise((resolve, reject) => {
    const w = new Worker(__filename, { workerData: job });
    w.on('message', ({ bad, stray, step, range }) => {
      const ok = !bad && !stray && step <= 1.5;
      if (!ok) failed++;
      console.log(`${ok ? 'PASS' : 'FAIL'} | ${job.sound}, seed ${job.seed} | bad samples ${bad}, notes off grid ${stray}, largest step ${step.toFixed(2)} dB (limit 1.5), overall range ${range.toFixed(1)} dB`);
    });
    w.on('error', reject); w.on('exit', resolve);
  }))).then(() => { console.log(failed ? `${failed} failed` : 'All passed'); process.exit(failed ? 1 : 0); });
} else {
  const S = synthFactory(), { sound, seed, COUNT } = workerData;
  if (S.SOUNDS[sound].recorded) S.load(sound, loadPack(sound)); // needs ffmpeg on the PATH
  let bad = 0, stray = 0, last = null; const levels = [];
  let carry = null;
  for (let k = 0; k < COUNT; k++) {
    const { dry, n, L, events } = S.render(sound, seed, k);
    stray += events.filter(([, at, strum]) => at % S.PU || strum < 0 || strum > 480).length;
    let e = 0;
    for (const c of ['l', 'r']) {
      const d = dry[c];
      for (let i = 0; i < n; i++) if (!Number.isFinite(d[i])) bad++;
      if (carry) for (let i = 0; i < n - L; i++) d[i] += carry[c][i]; // previous section's tail
      let x1 = 0, x2 = 0, y1 = 0, y2 = 0, z1 = 0, z2 = 0;
      for (let i = 0; i < L; i++) { // K-weighting
        const y = 1.53512485958697 * d[i] - 2.69169618940638 * x1 + 1.19839281085285 * x2 + 1.69065929318241 * y1 - 0.73248077421585 * y2;
        const z = y - 2 * y1 + y2 + 1.99004745483398 * z1 - 0.99007225036621 * z2;
        x2 = x1; x1 = d[i]; y2 = y1; y1 = y; z2 = z1; z1 = z; e += z * z;
      }
    }
    carry = { l: dry.l.slice(L), r: dry.r.slice(L) };
    if (k) levels.push(10 * Math.log10(e / L)); // section 0 fades in from silence
  }
  const steps = levels.slice(1).map((v, i) => Math.abs(v - levels[i]));
  parentPort.postMessage({ bad, stray, step: Math.max(...steps), range: Math.max(...levels) - Math.min(...levels) });
}
