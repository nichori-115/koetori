import test from 'node:test';
import assert from 'node:assert/strict';
import { LivePerfTracker } from '../dist/renderer/liveperf.js';

const BASE_CTX = {
  asrModel: 'standard',
  explicitModelPath: '',
  loadedModelPath: '/m/cohere-transcribe-2.0-Q5_K_M.gguf',
  downloadingAsr: false,
  isCpuBackend: true,
  translateEnabled: true,
};

test('fast live segments stay healthy, allow partials, and never suggest Nano', () => {
  const p = new LivePerfTracker();
  p.recordAsrOk(4.0, 700, 50, 1000);
  p.recordAsrOk(5.0, 800, 40, 6000);
  p.recordAsrOk(4.5, 750, 60, 11000);

  assert.equal(p.isLagging(0, 11000), false);
  assert.equal(p.allowPartial(0, 11000), true);
  assert.equal(p.shouldSuggestNano(BASE_CTX), false);
});

test('skipped ASR triggers lag + Nano suggestion, and two clean segments auto-recover lag & partials', () => {
  const p = new LivePerfTracker();
  p.recordAsrSkipped(1000);

  assert.equal(p.isLagging(0, 2000), true);
  assert.equal(p.allowPartial(0, 2000), false);
  assert.equal(p.shouldSuggestNano(BASE_CTX), true);

  // One fast segment is not enough to declare recovery yet
  p.recordAsrOk(4.0, 800, 100, 6000);
  assert.equal(p.isLagging(0, 6000), true);

  // Two consecutive fast clean segments clear the lag state and re-enable partials
  p.recordAsrOk(4.0, 800, 100, 10000);
  assert.equal(p.isLagging(0, 10000), false);
  assert.equal(p.allowPartial(0, 10000), true);
});

test('sustained high RTF disables partials and suggests Nano on standard model', () => {
  const p = new LivePerfTracker();
  p.recordAsrOk(4.0, 3600, 200, 1000);  // RTF 0.90
  p.recordAsrOk(4.0, 3800, 400, 5000);  // RTF 0.95
  assert.equal(p.allowPartial(0, 5000), false);
  assert.equal(p.shouldSuggestNano(BASE_CTX), false); // needs 3 samples

  p.recordAsrOk(4.0, 3600, 400, 9000);  // RTF 0.90
  assert.equal(p.shouldSuggestNano(BASE_CTX), true);
});

test('CPU + translation overload (repeated MT skips) suggests Nano and clears recent skip on MT ok', () => {
  const p = new LivePerfTracker();
  p.recordMtSkipped(1000);
  assert.equal(p.isMtSkippedRecently(2000), true);
  assert.equal(p.shouldSuggestNano(BASE_CTX), false);

  p.recordMtSkipped(4000);
  assert.equal(p.shouldSuggestNano(BASE_CTX), true);

  p.recordMtOk(6000);
  assert.equal(p.isMtSkippedRecently(6000), false);
});

test('Nano suggestion respects dismiss, nano mode, custom model path, and active downloads', () => {
  const p = new LivePerfTracker();
  p.recordAsrSkipped(1000);
  assert.equal(p.shouldSuggestNano({ ...BASE_CTX, asrModel: 'nano' }), false);
  assert.equal(p.shouldSuggestNano({ ...BASE_CTX, explicitModelPath: '/custom/model.gguf' }), false);
  assert.equal(p.shouldSuggestNano({ ...BASE_CTX, downloadingAsr: true }), false);
  assert.equal(p.shouldSuggestNano({ ...BASE_CTX, loadedModelPath: '/m/cohere-transcribe-2.0-nano-Q5_K_M.gguf' }), false);

  p.dismissNano();
  assert.equal(p.shouldSuggestNano(BASE_CTX), false);
  p.reset();
  assert.equal(p.shouldSuggestNano(BASE_CTX), false); // dismiss survives reset()
});
