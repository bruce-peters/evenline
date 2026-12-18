// Controls, the strip chart and saved settings.
(function () {
  'use strict';
  const E = window.Evenline;
  const $ = (id) => document.getElementById(id);
  const radios = (name) => [...document.querySelectorAll(`input[name="${name}"]`)];

  const SOUND_NAMES = { transit: 'Transit', lamplight: 'Lamplight', tidewater: 'Tidewater' };
  const PULSE_NAMES = { off: 'Off', low: 'Low', medium: 'Medium', high: 'High' };
  const PULSE_NOTES = {
    off: 'Music only. Use this to compare.',
    low: 'Barely there. Try this if the pulse bothers you.',
    medium: 'Clear flutter under the music.',
    high: 'Strong flutter.',
  };

  // ---------- Saved settings ----------

  const KEY = 'evenline.v1';
  const settings = { sound: 'transit', pulse: 'medium', volume: 0.7, timer: 0, binaural: false };
  try {
    const saved = JSON.parse(localStorage.getItem(KEY)) || {};
    if (Object.hasOwn(SOUND_NAMES, saved.sound)) settings.sound = saved.sound;
    if (Object.hasOwn(PULSE_NAMES, saved.pulse)) settings.pulse = saved.pulse;
    if (saved.volume >= 0 && saved.volume <= 1) settings.volume = saved.volume;
    if ([0, 25, 50, 90].includes(saved.timer)) settings.timer = saved.timer;
    settings.binaural = saved.binaural === true;
  } catch { /* private mode or damaged data: use the defaults */ }
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(settings)); } catch { /* not essential */ } };

  const engine = E.createEngine(settings, () => update());

  // ---------- Words ----------

  function statusText() {
    switch (engine.status) {
      case 'preparing': return 'Preparing the first section';
      case 'ready': return 'Ready. Best on headphones';
      case 'starting': return 'Starting';
      case 'paused': return 'Paused';
      case 'interrupted': return 'Audio was interrupted';
      case 'finished': return `${Math.round(engine.duration() / 60)} minutes done`;
      case 'failed': return `Could not play: ${engine.error}`;
    }
    if (engine.changingTo) return `Changing to ${SOUND_NAMES[engine.changingTo]}`;
    if (engine.isFinishing()) return 'Fading out';
    if (engine.notice) return engine.notice;
    if (settings.pulse !== 'off' && engine.elapsed() < 30 && !engine.marks.length) return 'Playing. The pulse is easing in';
    return 'Playing';
  }
  const BUTTON = { preparing: 'Preparing', starting: 'Starting', playing: 'Pause', paused: 'Resume', interrupted: 'Resume', failed: 'Try again' };

  function put(node, text) { if (node.textContent !== text) node.textContent = text; }

  let drawn = '';
  function update() {
    const playing = engine.status === 'playing', t = engine.elapsed();
    put($('status'), statusText());
    put($('play'), BUTTON[engine.status] || 'Play');
    $('play').setAttribute('aria-disabled', ['preparing', 'starting'].includes(engine.status));

    const started = !['preparing', 'ready', 'starting'].includes(engine.status);
    const left = settings.timer && started ? Math.ceil(Math.max(0, engine.duration() - t) / 60) : null;
    put($('minutes'), String(left ?? (settings.timer && !started ? settings.timer : Math.floor(t / 60))));
    put($('unit'), left === null ? 'min' : 'min left');
    if (!engine.changingTo) for (const r of radios('sound')) r.checked = r.value === settings.sound;
    put($('pulse-note'), PULSE_NOTES[settings.pulse]);
    put($('timer-note'), settings.timer ? `Fades out after ${settings.timer} minutes.` : 'Plays until you stop it.');

    // Redraw only when there is something new: about every 4 seconds while playing.
    const points = engine.history.reduce((n, p) => n + (p.t <= t), 0);
    const now = [points, engine.marks.length, settings.timer, engine.status === 'finished', $('chart').clientWidth].join();
    if (now !== drawn && !document.hidden) { drawn = now; draw(t); }
    if (debug) showDebug(playing);
  }

  // ---------- Chart ----------

  const CENTRE = -21, RANGE = 6; // dB either side

  function draw(t) {
    const svg = $('chart'), W = svg.clientWidth, H = svg.clientHeight, base = H - 24;
    if (!W) return;
    let span = settings.timer || 15;
    while (span * 60 < t) span *= 2;
    const x = (seconds) => seconds / 60 / span * W;
    const y = (level) => Math.max(4, Math.min(base - 4, base / 2 - (level - CENTRE) / RANGE * (base / 2)));

    // Keep rules at least 10 px apart and labels at least 70 px apart.
    const step = [1, 5, 10, 30, 60].find((s) => x(s * 60) >= 10) || 60;
    const label = [1, 5, 10, 30, 60, 120].find((s) => x(s * 60) >= 70) || 240;
    const major = step < 5 ? 5 : label;
    let out = '';
    for (let i = 1; i <= 7; i++) out += `<path class="${i === 4 ? 'major' : 'minor'}" d="M0 ${base * i / 8}H${W}"/>`;
    for (let m = step; m < span; m += step) out += `<path class="${m % major ? 'minor' : 'major'}" d="M${x(m * 60)} 0V${base}"/>`;
    out += `<path class="major" d="M0 ${base}H${W}"/>`;
    for (let m = 0; m <= span; m += label) {
      const end = x(m * 60) > W - 40;
      out += `<text x="${x(m * 60) + (end ? -6 : m ? 0 : 6)}" y="${H - 7}" text-anchor="${end ? 'end' : m ? 'middle' : 'start'}">${m || '0 min'}</text>`;
    }
    if (settings.timer) out += `<path class="end" d="M${W - 5} 0V${base}M${W - 2} 0V${base}"/>`;

    const points = engine.history.filter((p) => p.t <= t);
    // Marks close together become one, keeping the last word on each control.
    const groups = [];
    for (const m of engine.marks) {
      const g = groups[groups.length - 1];
      if (g && x(m.t - g.t) < 90) g.lines.set(m.kind, m.text);
      else groups.push({ t: m.t, lines: new Map([[m.kind, m.text]]) });
    }
    for (const g of groups) {
      out += `<path class="mark" d="M${x(g.t)} 0V${base}"/>`;
    }
    if (points.length) {
      out += `<path class="trace" d="M${points.map((p) => `${x(p.t).toFixed(1)} ${y(p.level).toFixed(1)}`).join('L')}"/>`;
      const last = points[points.length - 1];
      out += `<circle class="pen" cx="${x(last.t)}" cy="${y(last.level)}" r="4"/>`;
    }
    for (const g of groups) {
      const end = x(g.t) > W - 110;
      [...g.lines.values()].forEach((text, i) => {
        out += `<text x="${x(g.t) + (end ? -6 : 6)}" y="${18 + i * 17}" text-anchor="${end ? 'end' : 'start'}">${text}</text>`;
      });
    }
    svg.innerHTML = out;
  }

  // ---------- Controls ----------

  for (const r of radios('sound')) {
    r.checked = r.value === settings.sound;
    r.onchange = () => { engine.setSound(r.value, SOUND_NAMES[r.value]); save(); };
  }
  for (const r of radios('pulse')) {
    r.checked = r.value === settings.pulse;
    r.onchange = () => { engine.setPulse(r.value, `Pulse ${PULSE_NAMES[r.value].toLowerCase()}`); save(); };
  }
  for (const r of radios('timer')) {
    r.checked = Number(r.value) === settings.timer;
    r.onchange = () => { engine.setTimer(Number(r.value)); save(); };
  }
  $('binaural').checked = settings.binaural;
  $('binaural').onchange = (e) => { engine.setBinaural(e.target.checked); save(); };
  $('volume').value = Math.round(settings.volume * 100);
  $('volume').oninput = (e) => { engine.setVolume(e.target.value / 100); save(); };

  const toggle = () => { if ($('play').getAttribute('aria-disabled') !== 'true') engine.toggle(); };
  $('play').onclick = toggle;
  document.querySelector('form').onsubmit = (e) => e.preventDefault();
  document.addEventListener('keydown', (e) => {
    if (e.code !== 'Space' || e.repeat || e.ctrlKey || e.altKey || e.metaKey) return;
    // Space already means something on buttons, links, the checkbox and the summary. On a selected
    // radio button or the volume slider it does nothing, so there it can still mean play or pause.
    if (e.target.closest('button, a, summary, input[type="checkbox"], input[type="radio"]:not(:checked)')) return;
    e.preventDefault();
    toggle();
  });

  new ResizeObserver(() => update()).observe($('chart'));
  document.addEventListener('visibilitychange', () => update());

  // ---------- ?debug=1 ----------

  const debug = new URLSearchParams(location.search).has('debug');
  function showDebug() {
    $('debug').hidden = false;
    const s = engine.stats, mb = performance.memory ? `, memory ${Math.round(performance.memory.usedJSHeapSize / 1e6)} MB` : '';
    put($('debug'), `${E.workerMode}; queued ${engine.queued().toFixed(0)} s (lowest ${s.lowestQueue === Infinity ? 'n/a' : s.lowestQueue.toFixed(0) + ' s'}); ` +
      `sections ${s.sections}; late ${s.underruns}; off grid ${s.offGrid}${mb}`);
  }
  if (debug) E.engine = engine;

  engine.prepare();
  update();
})();
