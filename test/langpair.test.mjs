import test from 'node:test';
import assert from 'node:assert/strict';
import { targetAfterLanguageChange, languageAfterTargetChange } from '../dist/renderer/langpair.js';
import { asrModelLabel } from '../dist/renderer/modellabel.js';

test('changing the spoken language to the target flips the target to the language just left', () => {
  assert.equal(targetAfterLanguageChange('ja', 'en', 'en'), 'ja');
  assert.equal(targetAfterLanguageChange('en', 'ja', 'ja'), 'en');
  assert.equal(targetAfterLanguageChange('ja', 'zh', 'zh-hans'), 'ja');
  assert.equal(targetAfterLanguageChange('ja', 'zh', 'zh-hant'), 'ja');
});

test('no flip when the languages differ or translation is off', () => {
  assert.equal(targetAfterLanguageChange('ja', 'en', 'ja'), null);
  assert.equal(targetAfterLanguageChange('ja', 'en', 'off'), null);
  assert.equal(targetAfterLanguageChange('ja', 'fr', 'en'), null);
});

test('falls back to English/Japanese when the language left has no translation target', () => {
  assert.equal(targetAfterLanguageChange('fr', 'en', 'en'), 'ja');
  assert.equal(targetAfterLanguageChange('fr', 'ja', 'ja'), 'en');
});

test('choosing the spoken language as target moves the spoken language instead', () => {
  assert.equal(languageAfterTargetChange('en', 'ja', 'en'), 'ja');
  assert.equal(languageAfterTargetChange('ja', 'en', 'ja'), 'en');
  assert.equal(languageAfterTargetChange('ja', 'off', 'ja'), 'en');
  assert.equal(languageAfterTargetChange('en', 'off', 'en'), 'ja');
  assert.equal(languageAfterTargetChange('zh', 'ko', 'zh-hant'), 'ko');
  assert.equal(languageAfterTargetChange('ja', 'en', 'ko'), null);
  assert.equal(languageAfterTargetChange('ja', 'en', 'off'), null);
});

test('footer names the speech model from its file name', () => {
  assert.equal(asrModelLabel('/m/cohere-transcribe-2.0-Q5_K_M.gguf'), 'Cohere Transcribe 2');
  assert.equal(asrModelLabel('C:\\m\\cohere-transcribe-2.0-nano-Q5_K_M.gguf'), 'Cohere Transcribe 2 Nano');
  assert.equal(asrModelLabel('/tmp/cohere-transcribe-03-2026-Q5_K_M.gguf'), 'Cohere Transcribe 03-2026（旧モデル）');
  assert.equal(asrModelLabel('/m/my-cohere.gguf'), 'Cohere Transcribe');
  assert.equal(asrModelLabel(null), 'Cohere Transcribe');
});
