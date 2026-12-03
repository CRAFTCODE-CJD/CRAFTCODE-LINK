import { DEFAULT_OUTPUT_CEILINGS, normalizeOutputCeilings } from './output-ceiling.mjs';

export const OUTPUT_CEILINGS_KEY = 'craftlink.outputCeilings.v1';

export function readOutputCeilings(storage) {
  try { return normalizeOutputCeilings(JSON.parse(storage?.getItem(OUTPUT_CEILINGS_KEY) || 'null')); }
  catch { return {...DEFAULT_OUTPUT_CEILINGS}; }
}

// Like the selected output device, this is a preference of the listening PC,
// not part of a portable profile. No remote command calls this binder.
export function bindAudioOutputControls({mixer, storage, voice, stream, reset}) {
  let value = readOutputCeilings(storage);
  const apply = (candidate, persist) => {
    value = mixer.setOutputCeilings(candidate);
    voice.value = String(value.voice);
    stream.value = String(value.system);
    if (persist) {
      try { storage?.setItem(OUTPUT_CEILINGS_KEY, JSON.stringify(value)); } catch {}
    }
    return {...value};
  };
  apply(value, false);
  voice.addEventListener('change', () => apply({...value, voice:Number(voice.value)}, true));
  stream.addEventListener('change', () => apply({...value, system:Number(stream.value)}, true));
  reset.addEventListener('click', () => apply(DEFAULT_OUTPUT_CEILINGS, true));
  return {get value(){return {...value};}};
}
