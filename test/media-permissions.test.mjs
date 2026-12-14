import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isAllowedPermissionCheck,
  isAllowedPermissionRequest,
  resolveDisplayMediaRequest,
} from '../dist/main/media-permissions.mjs';

test('permission handlers allow display-capture alongside media and clipboard', () => {
  assert.equal(isAllowedPermissionRequest('media'), true);
  assert.equal(isAllowedPermissionRequest('display-capture'), true);
  assert.equal(isAllowedPermissionRequest('clipboard-sanitized-write'), true);
  assert.equal(isAllowedPermissionRequest('geolocation'), false);
  assert.equal(isAllowedPermissionRequest('notifications'), false);

  assert.equal(isAllowedPermissionCheck('media'), true);
  assert.equal(isAllowedPermissionCheck('display-capture'), true);
  assert.equal(isAllowedPermissionCheck('clipboard-sanitized-write'), true);
  assert.equal(isAllowedPermissionCheck('speaker-selection'), true);
  assert.equal(isAllowedPermissionCheck('geolocation'), false);
});

test('resolveDisplayMediaRequest returns audio-only loopback on Windows when video is not requested', async () => {
  let called = false;
  const res = await resolveDisplayMediaRequest(
    { audioRequested: true, videoRequested: false },
    async () => {
      called = true;
      return [{ id: 'screen:0:0', name: 'Entire screen' }];
    },
    'win32',
  );
  assert.equal(called, false);
  assert.deepEqual(res, { audio: 'loopback' });
});

test('resolveDisplayMediaRequest attaches primary screen when video is requested', async () => {
  const source = { id: 'screen:1:0', name: 'Display 1' };
  const res = await resolveDisplayMediaRequest(
    { audioRequested: true, videoRequested: true },
    async () => [source],
    'win32',
  );
  assert.deepEqual(res, { video: source, audio: 'loopback' });
});

test('resolveDisplayMediaRequest attaches screen source on darwin even if videoRequested is false', async () => {
  const source = { id: 'screen:0:0', name: 'Built-in Retina Display' };
  const res = await resolveDisplayMediaRequest(
    { audioRequested: true, videoRequested: false },
    async () => [source],
    'darwin',
  );
  assert.deepEqual(res, { video: source, audio: 'loopback' });
});

test('resolveDisplayMediaRequest returns empty when audio is not requested or no screen source exists', async () => {
  assert.deepEqual(
    await resolveDisplayMediaRequest({ audioRequested: false, videoRequested: true }, async () => [{ id: 's', name: 's' }], 'win32'),
    {},
  );
  assert.deepEqual(
    await resolveDisplayMediaRequest({ audioRequested: true, videoRequested: true }, async () => [], 'win32'),
    {},
  );
});
