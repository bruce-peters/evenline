"""Builds samples/lamplight.js from the original recordings.

    python tools/pack_samples.py <recordings folder>

The folder holds rhodes/, bass/, drums/ and vibes/, with the files named as in their source
repositories (see samples/CREDITS.md). Needs numpy, scipy and soundfile.

Everything is stored at 24 kHz because the app rolls off above 7 kHz anyway. Each note is trimmed to
its attack, levelled, and its exact pitch recorded, so the synth only has to play it back.
"""
import base64, glob, io, json, os, re, struct, sys
from math import gcd
import numpy as np
import soundfile as sf
from scipy.signal import resample_poly

SRC, RATE = sys.argv[1], 24000
NAMES = {'c': 0, 'db': 1, 'd': 2, 'eb': 3, 'e': 4, 'f': 5, 'gb': 6, 'g': 7, 'ab': 8, 'a': 9, 'bb': 10, 'b': 11}
db = lambda x: 10 ** (x / 20)
tracks = {'mono': [], 'stereo': []}
index = {}


def read(path):
    x, sr = sf.read(path, always_2d=True)
    return x, sr


def rms(x):
    return np.sqrt(np.mean(x ** 2))


def add(group, x, sr, seconds, info, level=None, peak=None, lead=0.002, fade=0.15):
    """Trim to the attack, cut to length, set the level, and append to the mono or stereo track."""
    m = x.mean(1)
    w = max(1, sr // 1000)
    env = np.sqrt(np.convolve(m * m, np.ones(w) / w, 'same'))
    start = max(0, int(np.argmax(env > env.max() * 0.1)) - int(lead * sr))
    x = x[start:start + int(seconds * sr)].copy()
    n = int(min(lead, 0.002) * sr)
    x[:n] *= np.linspace(0, 1, n)[:, None]
    n = int(fade * sr)
    x[-n:] *= (0.5 + 0.5 * np.cos(np.linspace(0, np.pi, n)))[:, None]
    g = gcd(RATE, sr)
    x = resample_poly(x, RATE // g, sr // g, axis=0)
    if level is not None: x *= db(level) / rms(x[:int(0.4 * RATE)])
    if peak is not None: x *= peak
    top = np.abs(x).max()
    if top > 0.98: print(f'  note: {group} {info} peaks at {top:.2f}, scaled down'); x *= 0.98 / top
    track = tracks['stereo' if x.shape[1] == 2 else 'mono']
    info.update(at=int(sum(len(t) for t in track)), n=len(x))
    if x.shape[1] == 2: info['stereo'] = True
    track.append(x)
    index.setdefault(group, []).append(info)


def cents_off(m, sr, midi):
    """Tuning error near an expected note, from the strength of its first six harmonics."""
    w = sr // 1000
    env = np.convolve(m * m, np.ones(w) / w, 'same')
    start = int(np.argmax(np.sqrt(env) > np.sqrt(env.max()) * 0.1))
    s = m[start + int(0.1 * sr):start + int(1.3 * sr)]
    n = 1 << 19
    S = np.abs(np.fft.rfft(s * np.hanning(len(s)), n))
    score = lambda c: S[np.round(np.arange(1, 7) * 440 * 2 ** ((midi + c / 100 - 69) / 12) * n / sr).astype(int)].sum()
    return max(range(-60, 61), key=score)


def loop_points(path):
    """Loop start and end from the WAV 'smpl' chunk that FLAC keeps as foreign metadata."""
    b = open(path, 'rb').read()
    i = 4
    while True:
        head, n = b[i], int.from_bytes(b[i + 1:i + 4], 'big')
        d = b[i + 4:i + 4 + n]
        i += 4 + n
        if head & 127 == 2 and d[:8] == b'riffsmpl' and struct.unpack('<9I', d[12:48])[7]:
            return struct.unpack('<6I', d[48:72])[2:4]
        if head & 128: return None


# ---------- Rhodes: three velocity layers, short loops unrolled with the note's own decay ----------
sfz = open(glob.glob(os.path.join(SRC, 'rhodes', '*stereo-looped.sfz'))[0], newline='').read()
for zone in (45, 50, 55, 59, 62, 65, 71, 76):
    chosen = {}
    for region in sfz.split('<region>'):
        g = dict(re.findall(r'(\w+)=(\S+)', region))
        if not g.get('sample', '').startswith(f'As_{zone:03d}_'): continue
        lo, hi = int(g.get('lovel', 1)), int(g.get('hivel', 127))
        for layer, velocity in enumerate((60, 84, 104)):
            if lo <= velocity <= hi: chosen.setdefault(g['sample'], []).append(layer)
    for name, layers in chosen.items():
        path = os.path.join(SRC, 'rhodes', name)
        x, sr = read(path)
        points, want = loop_points(path), int(3.2 * sr)
        if points and len(x) < want:
            a, b = points[0], points[1] + 1
            early, late = rms(x[int(0.3 * a):int(0.45 * a)]), rms(x[int(0.85 * a):a])
            rate = min(0, 20 * np.log10(late / early) / (0.55 * a / sr))  # dB per second, as recorded
            body, cycle = x[:b], x[a:b]
            tail = np.tile(cycle, (int(np.ceil((want - b) / len(cycle))), 1))
            tail = tail * db(min(rate, -3) * np.arange(len(tail)) / sr)[:, None]
            x = np.concatenate([body, tail])[:want]
        cents = cents_off(x.mean(1), sr, zone)
        add('ep', x, sr, 3.0, {'midi': zone + cents / 100, 'layers': layers}, level=-18)

# ---------- Double bass: files are named an octave above concert pitch ----------
for path in sorted(glob.glob(os.path.join(SRC, 'bass', '*.wav'))):
    name = os.path.basename(path)
    note, take = re.match(r'sneakybass_([a-g]b?\d)_finger_rr(\d)', name).groups()
    midi = 12 * int(note[-1]) + NAMES[note[:-1]]
    if midi not in range(33, 48, 2) or (note, take) == ('a3', '3'): continue  # a3 take 3 has no clear pitch
    x, sr = read(path)
    m = x.mean(1, keepdims=True)
    add('bass', m, sr, 1.5, {'midi': midi + cents_off(m[:, 0], sr, midi) / 100}, level=-18, lead=0.004)

# ---------- Vibraphone: files are named an octave below concert pitch ----------
for path in sorted(glob.glob(os.path.join(SRC, 'vibes', '*_v2_*.wav'))):
    note = os.path.basename(path).split('_')[2].lower()
    midi = 12 * (int(note[-1]) + 2) + NAMES[note[:-1]]
    if not 60 <= midi <= 84: continue
    x, sr = read(path)
    add('bell', x, sr, 2.8, {'midi': midi}, level=-20)

# ---------- Brushed drums: two microphones mixed, four takes at each strength ----------
def drum(group, stem, strengths, mics, seconds):
    for layer, v in enumerate(strengths):
        takes = []
        for take in range(1, 5):
            parts = [read(os.path.join(SRC, 'drums', f'{stem}_vl{v}_rr{take}{mic}.wav')) for mic in mics]
            n = min(len(p[0]) for p in parts)
            takes.append((sum(p[0][:n] for p in parts) / len(parts), parts[0][1]))
        top = np.mean([np.abs(t).max() for t, _ in takes])  # one gain per strength keeps take-to-take life
        for x, sr in takes: add(group, x, sr, seconds, {'layer': layer}, peak=0.6 / top, lead=0.001, fade=0.2)

drum('kick', 'marching_kick', (7, 9, 11), ('_beater', '_reso'), 0.45)
drum('snare', 'snare_hit', (7, 8, 9), ('_top', '_btm'), 0.6)
drum('hat', 'hh_closed', (5, 6, 7), ('',), 0.4)

# ---------- Write ----------
pack = {'rate': RATE, 'index': index}
for kind, parts in tracks.items():
    x, buffer = np.concatenate(parts), io.BytesIO()
    sf.write(buffer, x, RATE, format='FLAC', subtype='PCM_16')
    pack[kind] = base64.b64encode(buffer.getvalue()).decode()
    print(f'{kind}: {len(x) / RATE:.0f} s, {len(buffer.getvalue()) / 1e6:.1f} MB')
for group, items in index.items(): print(f'{group}: {len(items)} recordings')
out = os.path.join(os.path.dirname(__file__), '..', 'samples', 'lamplight.js')
with open(out, 'w', newline='\n') as f:
    f.write('// Built by tools/pack_samples.py. Sources and licenses: samples/CREDITS.md\n')
    f.write('(self.EvenlineSamples = self.EvenlineSamples || {}).lamplight = ' + json.dumps(pack) + ';\n')
print(f'samples/lamplight.js: {os.path.getsize(out) / 1e6:.1f} MB')
