// Audio capture (mic / system loopback / both) and decoding, all at 16 kHz mono.
export const SR = 16000;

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

  async start(source: 'mic' | 'system' | 'mix', micDeviceId: string): Promise<void> {
    // The context runs at 16 kHz; Chromium resamples every source for us.
    this.ctx = new AudioContext({ sampleRate: SR, latencyHint: 'interactive' });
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
    try {
      if (source === 'mic' || source === 'mix') {
        const s = await navigator.mediaDevices.getUserMedia({
          audio: {
            deviceId: micDeviceId ? { exact: micDeviceId } : undefined,
            echoCancellation: source === 'mix', noiseSuppression: true, autoGainControl: true, channelCount: 1,
          },
        });
        this.streams.push(s);
        this.ctx.createMediaStreamSource(s).connect(this.node);
      }
      if (source === 'system' || source === 'mix') {
        const s = await navigator.mediaDevices.getDisplayMedia({ audio: true, video: true });
        s.getVideoTracks().forEach((t) => { t.stop(); s.removeTrack(t); });
        if (!s.getAudioTracks().length) throw new Error('システム音声を取得できませんでした（この OS では未対応の可能性があります）');
        this.streams.push(s);
        this.ctx.createMediaStreamSource(s).connect(this.node);
      }
      for (const s of this.streams) for (const t of s.getAudioTracks()) t.addEventListener('ended', () => { if (!this.stopping) { this.stopping = true; this.onEnded?.(); } });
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
    this.streams.forEach((s) => s.getTracks().forEach((t) => t.stop()));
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
