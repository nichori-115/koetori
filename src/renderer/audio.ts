// Audio capture (mic / system loopback / both) and decoding, all at 16 kHz mono.
export const SR = 16000;

export type CaptureSource = 'mic' | 'system' | 'mix';
export type CaptureErrorCode = 'permission' | 'no-audio' | 'overconstrained' | 'busy' | 'unsupported' | 'unknown';

export class CaptureError extends Error {
  constructor(
    public readonly code: CaptureErrorCode,
    public readonly source: 'mic' | 'system',
    message: string,
  ) {
    super(message);
    this.name = 'CaptureError';
  }
}

export interface ClassifiedCaptureError {
  code: CaptureErrorCode;
  source: 'mic' | 'system';
  message: string;
  needsPermission: boolean;
  retryable: boolean;
}

export function classifyCaptureError(
  err: unknown,
  fallbackSource: 'mic' | 'system',
  platform: string,
): ClassifiedCaptureError {
  const src = err instanceof CaptureError ? err.source : fallbackSource;
  const e = err as { name?: string; message?: string; code?: CaptureErrorCode };
  const name = e?.name ?? '';
  const code = err instanceof CaptureError ? err.code : undefined;

  if (code === 'permission' || name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    if (src === 'system') {
      if (platform === 'darwin') {
        return {
          code: 'permission',
          source: 'system',
          needsPermission: true,
          retryable: false,
          message: 'macOS の「画面とシステムオーディオの収録」で Koetori を許可してください（許可した後はアプリの再起動が必要です）',
        };
      }
      return {
        code: 'permission',
        source: 'system',
        needsPermission: false,
        retryable: false,
        message: 'PC音声（システム出力）の収録が許可されませんでした。アプリを再起動するか、オーディオ設定を確認してください。',
      };
    }
    return {
      code: 'permission',
      source: 'mic',
      needsPermission: false,
      retryable: false,
      message: 'マイクへのアクセスが許可されていません。OS のプライバシー設定でマイクの使用を許可してください。',
    };
  }

  if (code === 'no-audio' || name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    if (src === 'system') {
      return {
        code: 'no-audio',
        source: 'system',
        needsPermission: false,
        retryable: true,
        message: platform === 'darwin'
          ? 'システム音声を取得できませんでした。macOS 13 以降と「画面とシステムオーディオの収録」の許可、および再生デバイスを確認してください。'
          : 'PC音声（システム出力）のオーディオを取得できませんでした。有効な再生デバイス（スピーカー／ヘッドホン）が接続されているか確認してください。',
      };
    }
    return {
      code: 'no-audio',
      source: 'mic',
      needsPermission: false,
      retryable: true,
      message: 'マイクが見つかりません。マイクが接続・有効になっているか確認してください。',
    };
  }

  if (code === 'overconstrained' || name === 'OverconstrainedError' || name === 'ConstraintNotSatisfiedError') {
    return {
      code: 'overconstrained',
      source: src,
      needsPermission: false,
      retryable: false,
      message: '選択されたマイクが見つかりません。設定画面からマイクを選び直してください。',
    };
  }

  if (code === 'busy' || name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') {
    return {
      code: 'busy',
      source: src,
      needsPermission: false,
      retryable: true,
      message: src === 'mic'
        ? 'マイクを開始できませんでした。他のアプリが使用中の可能性があります。'
        : 'PC音声のキャプチャを開始できませんでした。再生デバイスが有効か確認してください。',
    };
  }

  if (code === 'unsupported') {
    return {
      code: 'unsupported',
      source: src,
      needsPermission: false,
      retryable: false,
      message: e?.message || 'この環境では音声の取得に対応していません。',
    };
  }

  return {
    code: 'unknown',
    source: src,
    needsPermission: false,
    retryable: true,
    message: e?.message || String(err),
  };
}

function stopTracks(stream: MediaStream): void {
  stream.getTracks().forEach((t) => t.stop());
}

function stripVideoTracks(stream: MediaStream): void {
  stream.getVideoTracks().forEach((t) => {
    t.stop();
    stream.removeTrack(t);
  });
}

function hasLiveAudio(stream: MediaStream): boolean {
  return stream.getAudioTracks().some((t) => t.readyState === 'live');
}

function toTypedError(err: unknown, source: 'mic' | 'system'): CaptureError {
  if (err instanceof CaptureError) return err;
  const e = err as { name?: string; message?: string };
  const name = e?.name ?? '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return new CaptureError('permission', source, e?.message || 'Permission denied');
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return new CaptureError('no-audio', source, e?.message || 'Device not found');
  }
  if (name === 'OverconstrainedError' || name === 'ConstraintNotSatisfiedError') {
    return new CaptureError('overconstrained', source, e?.message || 'Overconstrained');
  }
  if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') {
    return new CaptureError('busy', source, e?.message || 'Device not readable');
  }
  return new CaptureError('unknown', source, e?.message || String(err));
}

/**
 * System output is captured unprocessed. With plain `audio: true` Chromium turns on echo cancellation,
 * noise suppression and automatic gain control, and its AGC drives the capture device's *system* volume:
 * on a loopback device it turned the level down to -66 dB and left it there, so capture went silent.
 * Without processing a device that cannot start also fails with NotReadableError instead of a live,
 * empty track.
 */
export const SYSTEM_AUDIO_CONSTRAINTS: MediaTrackConstraints = {
  echoCancellation: false, noiseSuppression: false, autoGainControl: false,
};

export async function acquireSystemStream(
  mediaDevices: Pick<MediaDevices, 'getDisplayMedia'> | undefined,
  platform: string,
): Promise<MediaStream> {
  if (!mediaDevices?.getDisplayMedia) {
    throw new CaptureError('unsupported', 'system', 'この環境ではシステム音声の取得に対応していません。');
  }

  // On Windows/Linux, request audio-only display media first so Chromium uses WASAPI loopback
  // without starting screen video capture. Fall back to video:true if audio-only is rejected
  // for constraint reasons (or on macOS where ScreenCaptureKit hooks screen sharing).
  if (platform !== 'darwin') {
    try {
      const s = await mediaDevices.getDisplayMedia({ audio: SYSTEM_AUDIO_CONSTRAINTS, video: false });
      stripVideoTracks(s);
      if (hasLiveAudio(s)) return s;
      stopTracks(s);
    } catch (e) {
      const typed = toTypedError(e, 'system');
      if (typed.code === 'permission') throw typed;
    }
  }

  let stream: MediaStream;
  try {
    stream = await mediaDevices.getDisplayMedia({ audio: SYSTEM_AUDIO_CONSTRAINTS, video: true });
  } catch (e) {
    throw toTypedError(e, 'system');
  }
  stripVideoTracks(stream);
  if (!hasLiveAudio(stream)) {
    stopTracks(stream);
    throw new CaptureError('no-audio', 'system', 'システム音声のオーディオトラックを取得できませんでした。');
  }
  return stream;
}

/** Chromium's mic processing. Noise suppression can clip consonants and word tails, and AGC makes
 *  the level swing at the start of speech, so both can be turned off for a close, clean mic. */
export interface MicProcessing { noiseSuppression: boolean; autoGainControl: boolean }
export const DEFAULT_MIC_PROCESSING: MicProcessing = { noiseSuppression: true, autoGainControl: true };

export function micConstraints(source: CaptureSource, micDeviceId: string, proc: MicProcessing = DEFAULT_MIC_PROCESSING): MediaTrackConstraints {
  return {
    deviceId: micDeviceId ? { exact: micDeviceId } : undefined,
    // Echo cancellation stays tied to "both": it keeps speaker output from being heard twice.
    echoCancellation: source === 'mix',
    noiseSuppression: proc.noiseSuppression,
    autoGainControl: proc.autoGainControl,
    channelCount: 1,
  };
}

export async function listMics(): Promise<MediaDeviceInfo[]> {
  return (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
}

export class Capture {
  private ctx!: AudioContext;
  private node!: AudioWorkletNode;
  private streams: MediaStream[] = [];
  private flushed: (() => void) | null = null;
  level = 0;

  /** Called once if the OS ends a capture stream (device unplugged, sharing stopped, sleep). */
  onEnded: (() => void) | null = null;
  private stopping = false;

  constructor(private onData: (pcm: Float32Array) => void) {}

  async start(source: CaptureSource, micDeviceId: string, platform = 'win32', micProc: MicProcessing = DEFAULT_MIC_PROCESSING): Promise<void> {
    // The context runs at 16 kHz; Chromium resamples every source for us.
    this.ctx = new AudioContext({ sampleRate: SR, latencyHint: 'interactive' });
    if (this.ctx.state === 'suspended') await this.ctx.resume();
    await this.ctx.audioWorklet.addModule('recorder-worklet.js');
    this.node = new AudioWorkletNode(this.ctx, 'recorder', { channelCount: 1, channelCountMode: 'explicit' });
    this.node.port.onmessage = (e) => {
      if (e.data === 'flushed') { this.flushed?.(); return; }
      const pcm = e.data as Float32Array;
      if (!pcm.length) return;
      let p = 0;
      for (let i = 0; i < pcm.length; i++) p = Math.max(p, Math.abs(pcm[i]));
      this.level = p;
      this.onData(pcm);
    };

    const connectStream = (s: MediaStream) => {
      const srcNode = this.ctx.createMediaStreamSource(s);
      if (source === 'mix') {
        const gain = this.ctx.createGain();
        gain.gain.value = 0.85;
        srcNode.connect(gain).connect(this.node);
      } else {
        srcNode.connect(this.node);
      }
    };

    try {
      if (source === 'mic' || source === 'mix') {
        if (!navigator.mediaDevices?.getUserMedia) {
          throw new CaptureError('unsupported', 'mic', 'この環境ではマイク入力に対応していません。');
        }
        let s: MediaStream;
        try {
          s = await navigator.mediaDevices.getUserMedia({ audio: micConstraints(source, micDeviceId, micProc) });
        } catch (e) {
          throw toTypedError(e, 'mic');
        }
        if (!hasLiveAudio(s)) {
          stopTracks(s);
          throw new CaptureError('no-audio', 'mic', 'マイクのオーディオトラックを取得できませんでした。');
        }
        this.streams.push(s);
        connectStream(s);
      }
      if (source === 'system' || source === 'mix') {
        const s = await acquireSystemStream(navigator.mediaDevices, platform);
        this.streams.push(s);
        connectStream(s);
      }
      for (const s of this.streams) {
        for (const t of s.getAudioTracks()) {
          t.addEventListener('ended', () => {
            if (!this.stopping) {
              this.stopping = true;
              this.onEnded?.();
            }
          });
        }
      }
    } catch (e) {
      await this.stop();
      throw e;
    }
    // Keep the worklet pulled without playing anything back.
    const mute = this.ctx.createGain();
    mute.gain.value = 0;
    this.node.connect(mute).connect(this.ctx.destination);
  }

  /** Stops capture after delivering every buffered sample. */
  async stop(): Promise<void> {
    this.stopping = true;
    if (this.node) {
      await new Promise<void>((r) => { this.flushed = r; this.node.port.postMessage('flush'); setTimeout(r, 500); });
    }
    this.streams.forEach(stopTracks);
    this.streams = [];
    await this.ctx?.close().catch(() => {});
  }
}

export function toPcm16(f: Float32Array): Uint8Array {
  const out = new Int16Array(f.length);
  for (let i = 0; i < f.length; i++) {
    const v = Math.max(-1, Math.min(1, f[i]));
    out[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
  }
  return new Uint8Array(out.buffer);
}

/** Encode mono float32 PCM into a standard 16-bit PCM WAV file for local playback. */
export function encodeWav(pcm: Float32Array, sampleRate = SR): Uint8Array {
  const pcm16 = toPcm16(pcm);
  const out = new Uint8Array(44 + pcm16.byteLength);
  const view = new DataView(out.buffer);
  const writeStr = (off: number, s: string) => { for (let i = 0; i < s.length; i++) out[off + i] = s.charCodeAt(i); };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + pcm16.byteLength, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, pcm16.byteLength, true);
  out.set(pcm16, 44);
  return out;
}

/** Keeps at most `maxSamples` of recent PCM audio for short input-test playback. */
export class TestAudioBuffer {
  private chunks: Float32Array[] = [];
  private total = 0;

  constructor(private readonly maxSamples = SR * 15) {}

  push(pcm: Float32Array): void {
    if (!pcm.length) return;
    const copy = new Float32Array(pcm);
    this.chunks.push(copy);
    this.total += copy.length;
    while (this.total > this.maxSamples && this.chunks.length > 1) {
      this.total -= this.chunks.shift()!.length;
    }
    if (this.total > this.maxSamples && this.chunks.length === 1) {
      const only = this.chunks[0];
      this.chunks[0] = only.slice(only.length - this.maxSamples);
      this.total = this.chunks[0].length;
    }
  }

  get length(): number {
    return this.total;
  }

  clear(): void {
    this.chunks = [];
    this.total = 0;
  }

  toFloat32Array(): Float32Array {
    const out = new Float32Array(this.total);
    let off = 0;
    for (const c of this.chunks) {
      out.set(c, off);
      off += c.length;
    }
    return out;
  }
}

/** Decode any browser-decodable audio/video file to 16 kHz mono float32. */
export async function decodeToMono16k(bytes: Uint8Array): Promise<Float32Array> {
  const ctx = new AudioContext({ sampleRate: SR });
  try {
    const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    const buf = await ctx.decodeAudioData(ab);
    if (buf.numberOfChannels === 1) return buf.getChannelData(0);
    const out = new Float32Array(buf.length);
    for (let c = 0; c < buf.numberOfChannels; c++) {
      const d = buf.getChannelData(c);
      for (let i = 0; i < d.length; i++) out[i] += d[i] / buf.numberOfChannels;
    }
    return out;
  } finally { await ctx.close(); }
}

export function mimeFor(file: string): string {
  const ext = file.split('.').pop()?.toLowerCase();
  return ({ wav: 'audio/wav', mp3: 'audio/mpeg', m4a: 'audio/mp4', mp4: 'video/mp4', ogg: 'audio/ogg', opus: 'audio/ogg', flac: 'audio/flac', webm: 'audio/webm' } as Record<string, string>)[ext || ''] || 'application/octet-stream';
}
