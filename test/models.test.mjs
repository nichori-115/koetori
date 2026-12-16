import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_ASR_MODEL_URL,
  NANO_ASR_MODEL_URL,
  asrSizeOf,
  asrSizesToKeep,
  fileNameOfUrl,
  isObsoleteAsrModel,
  needsAsrDownload,
  pickAsrModel,
  staleAsrFiles,
} from '../dist/main/models.mjs';

const OLD = '/data/models/cohere-transcribe-03-2026-Q5_K_M.gguf';
const NEW = '/data/models/cohere-transcribe-2.0-Q5_K_M.gguf';
const NANO = '/data/models/cohere-transcribe-2.0-nano-Q5_K_M.gguf';
const OLD_URL = 'https://intranet.example/koetori/cohere-transcribe-03-2026-Q5_K_M.gguf';

test('the default download is Cohere Transcribe 2', () => {
  assert.equal(fileNameOfUrl(DEFAULT_ASR_MODEL_URL), 'cohere-transcribe-2.0-Q5_K_M.gguf');
  assert.equal(isObsoleteAsrModel(fileNameOfUrl(DEFAULT_ASR_MODEL_URL)), false);
});

test('only Cohere Transcribe 03-2026 counts as obsolete', () => {
  assert.equal(isObsoleteAsrModel(OLD), true);
  assert.equal(isObsoleteAsrModel('C:\\Koetori\\models\\cohere-transcribe-03-2026-Q8_0.gguf'), true);
  assert.equal(isObsoleteAsrModel(NEW), false);
  assert.equal(isObsoleteAsrModel('cohere-transcribe-2.0-nano-Q8_0.gguf'), false);
});

test('a current model wins over an obsolete one wherever it is', () => {
  assert.equal(pickAsrModel(['/exe/models/cohere-transcribe-03-2026-Q5_K_M.gguf', NEW]), NEW);
  assert.equal(pickAsrModel([OLD]), OLD);
  assert.equal(pickAsrModel([]), null);
});

test('an auto-found obsolete model triggers the upgrade', () => {
  assert.equal(needsAsrDownload(OLD, '', DEFAULT_ASR_MODEL_URL), true);
});

test('no upgrade when the model is current, missing, or picked by the user', () => {
  assert.equal(needsAsrDownload(NEW, '', DEFAULT_ASR_MODEL_URL), false);
  assert.equal(needsAsrDownload(null, '', DEFAULT_ASR_MODEL_URL), false);
  assert.equal(needsAsrDownload(OLD, OLD, DEFAULT_ASR_MODEL_URL), false);
});

test('a stale explicit path that is not in use does not block the upgrade', () => {
  assert.equal(needsAsrDownload(OLD, '/gone/elsewhere.gguf', DEFAULT_ASR_MODEL_URL), true);
});

test('no upgrade when the organisation still serves the obsolete model', () => {
  assert.equal(needsAsrDownload(OLD, '', OLD_URL), false);
});

test('cleanup lists obsolete models and their partial downloads only', () => {
  const names = [
    'cohere-transcribe-03-2026-Q5_K_M.gguf',
    'cohere-transcribe-03-2026-Q8_0.gguf.part',
    'cohere-transcribe-2.0-Q5_K_M.gguf',
    'Hy-MT3-1.8B-Q4_K_M.gguf',
    'cohere-transcribe-03-2026-notes.txt',
  ];
  assert.deepEqual(staleAsrFiles(names, ['standard']), [
    'cohere-transcribe-03-2026-Q5_K_M.gguf',
    'cohere-transcribe-03-2026-Q8_0.gguf.part',
  ]);
});

test('cleanup never touches a protected (user-picked) model', () => {
  assert.deepEqual(staleAsrFiles(['cohere-transcribe-03-2026-Q5_K_M.gguf'], ['standard'], [OLD]), []);
  assert.deepEqual(staleAsrFiles(['cohere-transcribe-03-2026-Q5_K_M.gguf'], ['standard'], ['']), ['cohere-transcribe-03-2026-Q5_K_M.gguf']);
});

test('the nano download is Cohere Transcribe 2 Nano', () => {
  assert.equal(fileNameOfUrl(NANO_ASR_MODEL_URL), 'cohere-transcribe-2.0-nano-Q5_K_M.gguf');
  assert.equal(asrSizeOf(NANO_ASR_MODEL_URL), 'nano');
  assert.equal(asrSizeOf(NEW), 'standard');
  assert.equal(asrSizeOf(OLD), 'standard');
});

test('the wanted size wins; the other current size covers until it arrives', () => {
  assert.equal(pickAsrModel([NEW, NANO], 'nano'), NANO);
  assert.equal(pickAsrModel([NANO, NEW], 'standard'), NEW);
  assert.equal(pickAsrModel([OLD, NEW], 'nano'), NEW);
  assert.equal(pickAsrModel([OLD], 'nano'), OLD);
});

test('switching size downloads the other one', () => {
  assert.equal(needsAsrDownload(NEW, '', NANO_ASR_MODEL_URL), true);
  assert.equal(needsAsrDownload(NANO, '', DEFAULT_ASR_MODEL_URL), true);
  assert.equal(needsAsrDownload(OLD, '', NANO_ASR_MODEL_URL), true);
  assert.equal(needsAsrDownload(NANO, '', NANO_ASR_MODEL_URL), false);
  assert.equal(needsAsrDownload(NEW, NEW, NANO_ASR_MODEL_URL), false); // user-picked file stays
});

test('the other size is deleted only once the wanted one is in use', () => {
  const names = [
    'cohere-transcribe-2.0-Q5_K_M.gguf',
    'cohere-transcribe-2.0-nano-Q5_K_M.gguf.part',
    'cohere-transcribe-03-2026-Q5_K_M.gguf',
    'Hy-MT3-1.8B-Q4_K_M.gguf',
  ];
  // Switched to nano, still downloading: standard is in use, keep both and the partial nano.
  assert.deepEqual(asrSizesToKeep(NEW, 'nano'), ['standard', 'nano']);
  assert.deepEqual(staleAsrFiles(names, ['standard', 'nano']), ['cohere-transcribe-03-2026-Q5_K_M.gguf']);
  // Nano in use: the standard file goes.
  assert.deepEqual(asrSizesToKeep(NANO, 'nano'), ['nano']);
  assert.deepEqual(staleAsrFiles(names, ['nano']), [
    'cohere-transcribe-2.0-Q5_K_M.gguf',
    'cohere-transcribe-03-2026-Q5_K_M.gguf',
  ]);
  // Only an obsolete model, or none: delete nothing.
  assert.equal(asrSizesToKeep(OLD, 'nano'), null);
  assert.equal(asrSizesToKeep(null, 'standard'), null);
});

test('a user-picked model of the other size is never deleted', () => {
  assert.deepEqual(staleAsrFiles(['cohere-transcribe-2.0-Q5_K_M.gguf'], ['nano'], [NEW]), []);
});
