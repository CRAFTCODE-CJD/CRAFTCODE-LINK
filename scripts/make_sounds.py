"""Render LINK's four original local cues. No sampled or downloaded audio."""
from array import array
from math import exp, sin, tau, sqrt
from pathlib import Path
import sys
import wave

RATE = 48000


def smooth(value):
    x = max(0, min(value, 1))
    return x * x * (3 - 2 * x)


def key(t, hz, duration, brightness):
    # A soft mallet, a round low octave and a short detuned overtone.
    attack = smooth(t / .009)
    release = smooth((duration - t) / .12)
    phase = tau * hz * t + .26 * (1 - exp(-120 * t))
    body = .68 * sin(phase) + .25 * sin(.5 * phase)
    felt = .15 * sin(2.007 * phase) + .055 * sin(3.022 * phase)
    tone = body + brightness * felt * exp(-16 * t) + .08 * sin(.997 * phase)
    return attack * release * exp(-3.85 * t / duration) * tone


# Time, frequency, duration and velocity. All intervals share a D major palette.
CUES = {
    'message': (.9, .145, [(0, 739.99, .245, .68), (.083, 987.77, .31, .75)]),
    'joined': (.72, .155, [(0, 369.99, .39, .8), (.088, 554.37, .42, .76),
                          (.182, 739.99, .48, .55)]),
    'ended': (.5, .143, [(0, 554.37, .32, .75), (.1, 415.30, .36, .64),
                         (.206, 293.66, .47, .83)]),
    'ring': (.85, .164, [(0, 440, .66, .54), (.06, 659.25, .48, .74),
                         (.19, 880, .52, .6), (.465, 739.99, .55, .8),
                         (.69, 493.88, .61, .58), (.74, 587.33, .63, .77)]),
}


def write_sounds(folder):
    for name, (brightness, peak, notes) in CUES.items():
        length = max(at + duration for at, _, duration, _ in notes) + .145
        dry = [0.] * round(length * RATE)
        for onset, hz, duration, velocity in notes:
            start = round(onset * RATE)
            for i in range(round(duration * RATE)):
                dry[start + i] += velocity * key(i / RATE, hz, duration, brightness)
        wet = dry.copy()
        for ms, gain in ((29, .10), (53, .066), (92, .043), (121, .018)):
            for i in range(ms * RATE // 1000, len(wet)):
                wet[i] += gain * dry[i - ms * RATE // 1000]
        factor = peak / max(map(abs, wet))
        samples = array('h', (round(32767 * factor * n) for n in wet))
        rms = sqrt(sum(s*s for s in samples) / len(samples)) / 32767
        print(f'{name}: {length:.3f}s, peak {peak:.3f}, RMS {rms:.4f}')
        if sys.byteorder != 'little':
            samples.byteswap()
        with wave.open(str(folder / (name + '.wav')), 'wb') as output:
            output.setparams((1, 2, RATE, 0, 'NONE', 'not compressed'))
            output.writeframes(samples.tobytes())


if __name__ == '__main__':
    write_sounds(Path(__file__).resolve().parents[1] / 'src/renderer/assets')
