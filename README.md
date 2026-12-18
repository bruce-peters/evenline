# Evenline

Generates original instrumental focus music in the browser, with an optional 16 Hz loudness pulse locked to the beat. Play it at https://bruce-peters.github.io/evenline/, or download it and double-click `index.html`. Nothing to install, and the downloaded copy works offline.

- **Sounds:** Transit (120 BPM electronic), Lamplight (80 BPM lo-fi), Tidewater (60 BPM ambient).
- **Pulse:** Off, Low, Medium or High. Affects only 200 Hz to 1 kHz. Every level is equally loud, so Off is a fair comparison.
- **Binaural layer:** optional, headphones only.
- **Space** plays and pauses.

## Tuning the sound

Each sound is one block in `js/synth.js`. `layers` holds `[level in dB, reverb send, drive]`. If Transit is harsh, lower the arpeggio's `amt: 3000`. If it is muddy, lower the pad by 2 dB. Pulse depths are in `PULSE` at the top of `js/engine.js`. Rerun the tests after changes.

Transit and Tidewater are synthesised. Lamplight plays recordings of an electric piano, double bass, brushed drums and vibraphone, over a quiet synthesised pad. They are in `samples/lamplight.js` (3.7 MB, loaded only when Lamplight is chosen). Sources, licenses and the credit the piano requires are in [samples/CREDITS.md](samples/CREDITS.md). `tools/pack_samples.py` rebuilds the file from the original recordings.

## Tests

```powershell
node --experimental-websocket tests/run.mjs   # audio measurements in headless Chrome or Edge
node tests/long.cjs 96                        # long sessions: loudness steps, bad samples, timing (needs ffmpeg)
```

You can also open `tests/tests.html` directly. `index.html?debug=1` shows queue and timing figures.

## Evidence

The 16 Hz rate and the 200 Hz to 1 kHz band follow [Woods et al. 2024](https://pmc.ncbi.nlm.nih.gov/articles/PMC11499863/). It found a small benefit for sustained attention, mainly in people reporting more ADHD symptoms. Some authors worked for a company selling such music, and we found no independent replication. This app itself has not been tested on anyone's attention, and it is not a medical product.
