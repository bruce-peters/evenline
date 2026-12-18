// Decodes a sample pack in Node with ffmpeg, so the synth can be tested outside a browser.
const { spawnSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

module.exports = function loadPack(sound) {
  const scope = {};
  new Function('self', readFileSync(join(__dirname, '..', 'samples', `${sound}.js`), 'utf8'))(scope);
  const { rate, index, mono, stereo } = scope.EvenlineSamples[sound];
  const decode = (text, channels) => {
    const run = spawnSync('ffmpeg', ['-v', 'error', '-i', '-', '-f', 'f32le', '-'], { input: Buffer.from(text, 'base64'), maxBuffer: 1e9 });
    if (run.error) return null; // no ffmpeg
    const all = new Float32Array(new Uint8Array(run.stdout).buffer);
    return Array.from({ length: channels }, (_, c) => Float32Array.from({ length: all.length / channels }, (_, i) => all[i * channels + c]));
  };
  const m = decode(mono, 1);
  return m && { rate, index, mono: m, stereo: decode(stereo, 2) };
};
