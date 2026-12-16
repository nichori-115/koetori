import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_ASR_MODEL_URL,
  fileNameOfUrl,
  isObsoleteAsrModel,
  needsAsrUpgrade,
  obsoleteAsrFiles,
  pickAsrModel,
} from '../dist/main/models.mjs';

const OLD = '/data/models/cohere-transcribe-03-2026-Q5_K_M.gguf';
const NEW = '/data/models/cohere-transcribe-2.0-Q5_K_M.gguf';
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
  assert.equal(needsAsrUpgrade(OLD, '', DEFAULT_ASR_MODEL_URL), true);
});

test('no upgrade when the model is current, missing, or picked by the user', () => {
  assert.equal(needsAsrUpgrade(NEW, '', DEFAULT_ASR_MODEL_URL), false);
  assert.equal(needsAsrUpgrade(null, '', DEFAULT_ASR_MODEL_URL), false);
  assert.equal(needsAsrUpgrade(OLD, OLD, DEFAULT_ASR_MODEL_URL), false);
});

test('a stale explicit path that is not in use does not block the upgrade', () => {
  assert.equal(needsAsrUpgrade(OLD, '/gone/elsewhere.gguf', DEFAULT_ASR_MODEL_URL), true);
});

test('no upgrade when the organisation still serves the obsolete model', () => {
  assert.equal(needsAsrUpgrade(OLD, '', OLD_URL), false);
});

test('cleanup lists obsolete models and their partial downloads only', () => {
  const names = [
    'cohere-transcribe-03-2026-Q5_K_M.gguf',
    'cohere-transcribe-03-2026-Q8_0.gguf.part',
    'cohere-transcribe-2.0-Q5_K_M.gguf',
    'Hy-MT3-1.8B-Q4_K_M.gguf',
    'cohere-transcribe-03-2026-notes.txt',
  ];
  assert.deepEqual(obsoleteAsrFiles(names), [
    'cohere-transcribe-03-2026-Q5_K_M.gguf',
    'cohere-transcribe-03-2026-Q8_0.gguf.part',
  ]);
});

test('cleanup never touches a protected (user-picked) model', () => {
  assert.deepEqual(obsoleteAsrFiles(['cohere-transcribe-03-2026-Q5_K_M.gguf'], [OLD]), []);
  assert.deepEqual(obsoleteAsrFiles(['cohere-transcribe-03-2026-Q5_K_M.gguf'], ['']), ['cohere-transcribe-03-2026-Q5_K_M.gguf']);
});
