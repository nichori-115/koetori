import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizationGain, normalizeLevel, speechLevel } from '../dist/main/loudness.mjs';

const SR = 16000;
function tone(sec, amp) {
  const out = new Float32Array(Math.round(sec * SR));
  for (let i = 0; i < out.length; i++) out[i] = amp * Math.sin((2 * Math.PI * 220 * i) / SR);
  return out;
}
const rms = (a) => Math.sqrt(a.reduce((s, v) => s + v * v, 0) / a.length);
const peak = (a) => a.reduce((p, v) => Math.max(p, Math.abs(v)), 0);

test('quiet speech is raised to about the target level', () => {
  const out = normalizeLevel(tone(1, 0.02));          // rms ≈ 0.014
  assert.ok(Math.abs(rms(out) - 0.05) < 0.005, `rms ${rms(out)}`);
});

test('loud audio is left untouched', () => {
  const pcm = tone(1, 0.5);
  assert.equal(normalizationGain(pcm), 1);
  assert.equal(normalizeLevel(pcm), pcm);
});

test('gain is capped at +20 dB for near-silence', () => {
  assert.equal(normalizationGain(tone(1, 0.0005)), 10);
});

test('a loud click does not get pushed into clipping', () => {
  const pcm = tone(1, 0.01);
  pcm[100] = 0.5;
  const out = normalizeLevel(pcm);
  assert.ok(peak(out) <= 0.95 + 1e-6, `peak ${peak(out)}`);
});

test('pauses do not lower the measured speech level', () => {
  const speech = tone(1, 0.1);
  const withPause = new Float32Array(SR * 3);
  withPause.set(speech, SR);                            // 1 s silence, 1 s speech, 1 s silence
  assert.ok(speechLevel(withPause) > 0.06, `level ${speechLevel(withPause)}`);
});

test('silent or empty clips are returned as-is', () => {
  assert.equal(normalizationGain(new Float32Array(SR)), 1);
  assert.equal(normalizationGain(new Float32Array(0)), 1);
});
