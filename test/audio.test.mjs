import test from 'node:test';
import assert from 'node:assert/strict';
import {
  Capture,
  CaptureError,
  SYSTEM_AUDIO_CONSTRAINTS,
  TestAudioBuffer,
  acquireSystemStream,
  classifyCaptureError,
  encodeWav,
  micConstraints,
  toPcm16,
} from '../dist/renderer/audio.js';

const RAW = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };

function makeTrack(kind, readyState = 'live') {
  const listeners = new Map();
  return {
    kind,
    readyState,
    stopped: false,
    stop() {
      this.stopped = true;
      this.readyState = 'ended';
    },
    addEventListener(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    emit(ev) {
      for (const fn of listeners.get(ev) ?? []) fn();
    },
  };
}

function makeStream(audioTracks = [], videoTracks = []) {
  const tracks = { audio: [...audioTracks], video: [...videoTracks] };
  return {
    getAudioTracks: () => [...tracks.audio],
    getVideoTracks: () => [...tracks.video],
    getTracks: () => [...tracks.audio, ...tracks.video],
    removeTrack(t) {
      tracks.audio = tracks.audio.filter((x) => x !== t);
      tracks.video = tracks.video.filter((x) => x !== t);
    },
  };
}

test('acquireSystemStream requests audio-only on Windows and avoids video capture', async () => {
  const calls = [];
  const audioTrack = makeTrack('audio', 'live');
  const stream = makeStream([audioTrack]);
  const res = await acquireSystemStream(
    {
      async getDisplayMedia(constraints) {
        calls.push(constraints);
        return stream;
      },
    },
    'win32',
  );
  assert.equal(res, stream);
  assert.deepEqual(calls, [{ audio: RAW, video: false }]);
});

test('system audio is requested without echo cancellation, noise suppression or auto gain', () => {
  assert.deepEqual(SYSTEM_AUDIO_CONSTRAINTS, RAW);
});

test('acquireSystemStream on macOS requests video with unprocessed audio and drops the video track', async () => {
  const calls = [];
  const videoTrack = makeTrack('video', 'live');
  const stream = makeStream([makeTrack('audio', 'live')], [videoTrack]);
  const res = await acquireSystemStream(
    { async getDisplayMedia(constraints) { calls.push(constraints); return stream; } },
    'darwin',
  );
  assert.equal(res, stream);
  assert.deepEqual(calls, [{ audio: RAW, video: true }]);
  assert.equal(videoTrack.stopped, true);
});

test('acquireSystemStream falls back to video:true on Windows when audio-only is rejected by constraints', async () => {
  const calls = [];
  const videoTrack = makeTrack('video', 'live');
  const audioTrack = makeTrack('audio', 'live');
  const fallbackStream = makeStream([audioTrack], [videoTrack]);
  const res = await acquireSystemStream(
    {
      async getDisplayMedia(constraints) {
        calls.push(constraints);
        if (!constraints.video) {
          const err = new Error('video must be requested');
          err.name = 'TypeError';
          throw err;
        }
        return fallbackStream;
      },
    },
    'win32',
  );
  assert.equal(res, fallbackStream);
  assert.deepEqual(calls, [{ audio: RAW, video: false }, { audio: RAW, video: true }]);
  assert.equal(videoTrack.stopped, true);
  assert.equal(fallbackStream.getVideoTracks().length, 0);
});

test('acquireSystemStream does not fall back on NotAllowedError', async () => {
  const calls = [];
  await assert.rejects(
    acquireSystemStream(
      {
        async getDisplayMedia(constraints) {
          calls.push(constraints);
          const err = new Error('Permission denied');
          err.name = 'NotAllowedError';
          throw err;
        },
      },
      'win32',
    ),
    (err) => err instanceof CaptureError && err.code === 'permission' && err.source === 'system',
  );
  assert.equal(calls.length, 1);
});

test('acquireSystemStream throws no-audio when display stream has no live audio tracks', async () => {
  const endedTrack = makeTrack('audio', 'ended');
  await assert.rejects(
    acquireSystemStream(
      {
        async getDisplayMedia() {
          return makeStream([endedTrack], [makeTrack('video', 'live')]);
        },
      },
      'darwin',
    ),
    (err) => err instanceof CaptureError && err.code === 'no-audio' && err.source === 'system',
  );
  assert.equal(endedTrack.stopped, true);
});

test('acquireSystemStream throws unsupported when mediaDevices is missing', async () => {
  await assert.rejects(
    acquireSystemStream(undefined, 'win32'),
    (err) => err instanceof CaptureError && err.code === 'unsupported',
  );
});

test('classifyCaptureError produces platform-appropriate user messages', () => {
  const macPerm = Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' });
  const cMac = classifyCaptureError(macPerm, 'system', 'darwin');
  assert.equal(cMac.needsPermission, true);
  assert.equal(cMac.retryable, false);
  assert.match(cMac.message, /画面とシステムオーディオの収録/);

  const winPerm = classifyCaptureError(macPerm, 'system', 'win32');
  assert.equal(winPerm.needsPermission, false);
  assert.equal(winPerm.retryable, false);
  assert.match(winPerm.message, /PC音声/);

  const noAudio = new CaptureError('no-audio', 'system', 'no track');
  const cNoAudio = classifyCaptureError(noAudio, 'system', 'win32');
  assert.equal(cNoAudio.retryable, true);
  assert.match(cNoAudio.message, /再生デバイス/);

  const over = Object.assign(new Error('bad id'), { name: 'OverconstrainedError' });
  const cOver = classifyCaptureError(over, 'mic', 'win32');
  assert.equal(cOver.retryable, false);
  assert.match(cOver.message, /選択されたマイク/);
});

test('Capture.start wires system, mic, and mix modes and cleans up on error', async () => {
  const origAudioContext = globalThis.AudioContext;
  const origAudioWorkletNode = globalThis.AudioWorkletNode;
  const origNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  const gainsCreated = [];
  let workletNode;
  let ctxClosed = false;

  class MockGain {
    constructor() { this.gain = { value: 1 }; this.connected = []; gainsCreated.push(this); }
    connect(dest) { this.connected.push(dest); return dest; }
  }
  class MockAudioContext {
    constructor() {
      this.state = 'suspended';
      this.resumed = false;
      this.destination = { kind: 'dest' };
      this.audioWorklet = { addModule: async () => {} };
    }
    async resume() { this.resumed = true; this.state = 'running'; }
    createMediaStreamSource(stream) { return { stream, connect: (d) => d }; }
    createGain() { return new MockGain(); }
    async close() { ctxClosed = true; }
  }
  class MockWorkletNode {
    constructor() {
      workletNode = this;
      this.port = {
        onmessage: null,
        postMessage: (m) => { if (m === 'flush') this.port.onmessage?.({ data: 'flushed' }); },
      };
    }
    connect(d) { return d; }
  }

  globalThis.AudioContext = MockAudioContext;
  globalThis.AudioWorkletNode = MockWorkletNode;

  try {
    // 1. mix mode succeeds with both mic and system streams, fires onEnded
    const micTrack = makeTrack('audio', 'live');
    const sysTrack = makeTrack('audio', 'live');
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        mediaDevices: {
          getUserMedia: async () => makeStream([micTrack]),
          getDisplayMedia: async () => makeStream([sysTrack]),
        },
      },
    });
    const received = [];
    const cap = new Capture((pcm) => received.push(pcm));
    let endedCount = 0;
    cap.onEnded = () => { endedCount++; };
    await cap.start('mix', '', 'win32');

    // Mix creates two 0.85 GainNodes + one 0 mute GainNode
    assert.equal(gainsCreated.filter((g) => g.gain.value === 0.85).length, 2);
    workletNode.port.onmessage({ data: new Float32Array([0.5, -0.25]) });
    assert.equal(received.length, 1);
    assert.equal(cap.level, 0.5);

    sysTrack.emit('ended');
    assert.equal(endedCount, 1);
    await cap.stop();
    assert.equal(micTrack.stopped, true);
    assert.equal(sysTrack.stopped, true);
    assert.equal(ctxClosed, true);

    // 2. mix mode cleans up mic stream if getDisplayMedia fails
    const micTrack2 = makeTrack('audio', 'live');
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        mediaDevices: {
          getUserMedia: async () => makeStream([micTrack2]),
          getDisplayMedia: async () => {
            const e = new Error('denied');
            e.name = 'NotAllowedError';
            throw e;
          },
        },
      },
    });
    const cap2 = new Capture(() => {});
    await assert.rejects(
      cap2.start('mix', '', 'win32'),
      (e) => e instanceof CaptureError && e.source === 'system' && e.code === 'permission',
    );
    assert.equal(micTrack2.stopped, true);
  } finally {
    globalThis.AudioContext = origAudioContext;
    globalThis.AudioWorkletNode = origAudioWorkletNode;
    if (origNavigator) Object.defineProperty(globalThis, 'navigator', origNavigator);
  }
});

test('toPcm16 clamps and converts float32 samples', () => {
  const bytes = toPcm16(new Float32Array([-1.5, -1, 0, 1, 1.5]));
  const i16 = new Int16Array(bytes.buffer);
  assert.deepEqual(Array.from(i16), [-32768, -32768, 0, 32767, 32767]);
});

test('encodeWav produces a valid 16kHz mono PCM16 WAV header and payload', () => {
  const wav = encodeWav(new Float32Array([0, 0.5, -0.5]));
  assert.equal(wav.byteLength, 44 + 6);
  assert.equal(Buffer.from(wav.subarray(0, 4)).toString('ascii'), 'RIFF');
  assert.equal(Buffer.from(wav.subarray(8, 12)).toString('ascii'), 'WAVE');
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  assert.equal(view.getUint32(4, true), 36 + 6);
  assert.equal(view.getUint16(20, true), 1);
  assert.equal(view.getUint16(22, true), 1);
  assert.equal(view.getUint32(24, true), 16000);
  assert.equal(view.getUint16(34, true), 16);
  assert.equal(view.getUint32(40, true), 6);
});

test('TestAudioBuffer caps retained samples to maxSamples', () => {
  const buf = new TestAudioBuffer(5);
  buf.push(new Float32Array([1, 2, 3]));
  buf.push(new Float32Array([4, 5, 6]));
  assert.equal(buf.length, 3);
  assert.deepEqual(Array.from(buf.toFloat32Array()), [4, 5, 6]);

  const buf2 = new TestAudioBuffer(4);
  buf2.push(new Float32Array([10, 20, 30, 40, 50, 60]));
  assert.equal(buf2.length, 4);
  assert.deepEqual(Array.from(buf2.toFloat32Array()), [30, 40, 50, 60]);

  buf2.clear();
  assert.equal(buf2.length, 0);
});

test('micConstraints keeps Chromium processing on by default', () => {
  assert.deepEqual(micConstraints('mic', ''), {
    deviceId: undefined, echoCancellation: false, noiseSuppression: true, autoGainControl: true, channelCount: 1,
  });
});

test('micConstraints applies the noise suppression and AGC settings', () => {
  const c = micConstraints('mic', 'dev1', { noiseSuppression: false, autoGainControl: false });
  assert.deepEqual(c.deviceId, { exact: 'dev1' });
  assert.equal(c.noiseSuppression, false);
  assert.equal(c.autoGainControl, false);
  assert.equal(c.echoCancellation, false);
});

test('micConstraints keeps echo cancellation for "both" regardless of the settings', () => {
  const c = micConstraints('mix', '', { noiseSuppression: false, autoGainControl: true });
  assert.equal(c.echoCancellation, true);
  assert.equal(c.noiseSuppression, false);
  assert.equal(c.autoGainControl, true);
});
