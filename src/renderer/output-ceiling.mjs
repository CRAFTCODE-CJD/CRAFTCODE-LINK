// Digital playback ceilings. The final master bus keeps its own fixed -3 dBFS
// ceiling. These preferences affect only this device's incoming audio, not
// capture, microphone permissions or the tracks forwarded to other guests.
export const OUTPUT_CEILING_CHOICES = Object.freeze([-24, -21, -18, -15, -12, -9, -6, -3]);
export const DEFAULT_OUTPUT_CEILINGS = Object.freeze({voice: -9, system: -3});

export function outputCeiling(value, role) {
  return OUTPUT_CEILING_CHOICES.includes(value) ? value : DEFAULT_OUTPUT_CEILINGS[role] ?? -3;
}

export function normalizeOutputCeilings(value) {
  return {voice: outputCeiling(value?.voice, 'voice'), system: outputCeiling(value?.system, 'system')};
}

// Retain the previous linear region at the default settings. At lower limits
// the knee follows the chosen ceiling: it must never exceed that ceiling.
const curves = new Map();
export function peakCurve(role, requested) {
  const voice = role === 'voice';
  const db = outputCeiling(requested, voice ? 'voice' : 'system');
  const key = `${voice?'voice':'mix'}:${db}`;
  if (!curves.has(key)) {
    const ceiling = 10 ** (db / 20);
    const knee = Math.min(voice ? 0.25 : 0.5, ceiling * 0.75);
    const margin = ceiling - knee;
    curves.set(key, Float32Array.from({length: 8193}, (_, i) => {
      const x = i / 4096 - 1;
      const magnitude = Math.abs(x);
      return magnitude <= knee ? x : Math.sign(x) * (knee + margin * Math.tanh((magnitude - knee) / margin));
    }));
  }
  return curves.get(key);
}
