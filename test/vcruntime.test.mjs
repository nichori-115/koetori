import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRegVersion, isNewEnough, judge, vcMessage, checkVcRuntime } from '../dist/main/vcruntime.mjs';

const REG = '\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\VisualStudio\\14.0\\VC\\Runtimes\\x64\r\n    Version    REG_SZ    v14.40.33810.00\r\n\r\n';

test('parses the runtime version from reg query output', () => {
  assert.deepEqual(parseRegVersion(REG), [14, 40, 33810]);
  assert.deepEqual(parseRegVersion('    Version    REG_SZ    14.38.33130'), [14, 38, 33130]);
  assert.equal(parseRegVersion(''), null);
  assert.equal(parseRegVersion('ERROR: The system was unable to find the specified registry key or value.'), null);
});

test('14.40 and newer are accepted', () => {
  assert.equal(isNewEnough([14, 40, 0]), true);
  assert.equal(isNewEnough([14, 44, 35211]), true);
  assert.equal(isNewEnough([15, 0, 0]), true);
  assert.equal(isNewEnough([14, 38, 33130]), false);
});

test('judge: old version blocks, missing key blocks only without the DLL', () => {
  assert.deepEqual(judge([14, 42, 1], false), { ok: true });
  assert.deepEqual(judge([14, 29, 30133], true), { ok: false, reason: 'old', version: '14.29.30133' });
  assert.deepEqual(judge(null, true), { ok: true });
  assert.deepEqual(judge(null, false), { ok: false, reason: 'missing' });
});

test('message names the problem and the download link', () => {
  assert.match(vcMessage({ ok: false, reason: 'missing' }), /Visual C\+\+.*入っていません.*aka\.ms/);
  assert.match(vcMessage({ ok: false, reason: 'old', version: '14.29.30133' }), /14\.29\.30133.*14\.40/);
  assert.equal(vcMessage({ ok: true }), '');
});

test('the check passes off Windows', async () => {
  if (process.platform !== 'win32') assert.deepEqual(await checkVcRuntime(), { ok: true });
});
