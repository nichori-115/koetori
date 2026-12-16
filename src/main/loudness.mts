// Level normalization before speech recognition.
// A distant or quiet talker reaches the model far below the level it was trained on; raising the clip
// to a steady speech level helps it, while clips that are already loud (e.g. PC audio) are left alone.

const FRAME = 480;              // 30 ms at 16 kHz
const TARGET_RMS = 0.05;        // ≈ -26 dBFS speech level
const MAX_GAIN = 10;            // at most +20 dB, so near-silence is not blown up into loud noise
const PEAK_LIMIT = 0.95;        // never push a peak into clipping

/** Speech level of a clip: the 90th percentile of 30 ms frame RMS, so pauses do not drag it down. */
export function speechLevel(pcm: Float32Array): number {
  const n = Math.floor(pcm.length / FRAME);
  if (n === 0) return 0;
  const e = new Float32Array(n);
  for (let f = 0; f < n; f++) {
    let s = 0;
    for (let i = f * FRAME, end = i + FRAME; i < end; i++) s += pcm[i] * pcm[i];
    e[f] = Math.sqrt(s / FRAME);
  }
  e.sort();
  return e[Math.min(n - 1, Math.floor(n * 0.9))];
}

/** Gain that brings the clip up to the target level: never below 1, never above MAX_GAIN, never clipping. */
export function normalizationGain(pcm: Float32Array): number {
  const level = speechLevel(pcm);
  if (level <= 0) return 1;
  let peak = 0;
  for (let i = 0; i < pcm.length; i++) { const a = Math.abs(pcm[i]); if (a > peak) peak = a; }
  let g = Math.min(TARGET_RMS / level, MAX_GAIN);
  if (peak > 0) g = Math.min(g, PEAK_LIMIT / peak);
  return Math.max(1, g);
}

/** The clip raised to speech level; returns the input itself when no boost is needed. */
export function normalizeLevel(pcm: Float32Array): Float32Array {
  const g = normalizationGain(pcm);
  if (g <= 1.01) return pcm;
  const out = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) out[i] = pcm[i] * g;
  return out;
}
