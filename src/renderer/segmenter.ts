// Energy-based voice activity segmentation for 16 kHz mono PCM.
// Cuts audio into speech segments (<= MAX_SEC) at natural pauses, and drops silence —
// Cohere Transcribe tends to hallucinate text on silence, so we never feed it any.

const SR = 16000;
const FRAME = 480;            // 30 ms
const PREROLL = 10;           // 300 ms kept before speech onset
const MAX_SEC = 30;

function rms(f: Float32Array): number {
  let s = 0;
  for (let i = 0; i < f.length; i++) s += f[i] * f[i];
  return Math.sqrt(s / f.length);
}

function concat(parts: Float32Array[]): Float32Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Float32Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

export type SegmentHandler = (startSec: number, endSec: number, pcm: Float32Array) => void;

export class Segmenter {
  private pending = new Float32Array(0);
  private pos = 0;
  private preroll: Float32Array[] = [];
  private seg: Float32Array[] | null = null;
  private segStart = 0;
  private silence = 0;
  private speech = 0;
  private run = 0;                                // consecutive loud frames (onset needs 2)
  // Noise floor = a low percentile of recent frame energies, so the gate follows the input level
  // (quiet mic, distant talker, low PC volume) instead of using a fixed loudness threshold.
  private hist = new Float32Array(200);           // last 6 s of frame RMS
  private histN = 0;

  constructor(private onSegment: SegmentHandler, private live = false) {}

  push(data: Float32Array): void {
    const buf = this.pending.length ? concat([this.pending, data]) : data;
    let off = 0;
    for (; off + FRAME <= buf.length; off += FRAME) this.frame(buf.slice(off, off + FRAME));
    this.pending = buf.slice(off);
  }

  flush(): void {
    if (this.pending.length) {
      const f = new Float32Array(FRAME);
      f.set(this.pending);
      this.pending = new Float32Array(0);
      this.frame(f);
    }
    if (this.seg) this.emit();
  }

  private frame(f: Float32Array): void {
    const e = rms(f);
    this.hist[this.histN++ % this.hist.length] = e;
    const isSpeech = e > this.threshold();
    this.run = isSpeech ? this.run + 1 : 0;
    const t = this.pos;
    this.pos += FRAME;

    if (!this.seg) {
      if (this.run >= 2) {                        // ignore single-frame clicks
        this.seg = [...this.preroll, f];
        this.segStart = t - this.preroll.length * FRAME;
        this.preroll = [];
        this.silence = 0;
        this.speech = 2;
      } else {
        this.preroll.push(f);
        if (this.preroll.length > PREROLL) this.preroll.shift();
      }
      return;
    }

    this.seg.push(f);
    if (isSpeech) { this.speech++; this.silence = 0; } else this.silence++;
    const len = (this.seg.length * FRAME) / SR;
    const sil = (this.silence * FRAME) / SR;
    // Prefer longer segments (more context = better accuracy), but cut at pauses.
    // Live captions favour latency; offline favours context (longer segments = better accuracy).
    const cut = this.live
      ? (sil >= 0.7 || (len >= 4 && sil >= 0.35) || (len >= 10 && sil >= 0.15) || len >= 14)
      : (sil >= 1.5 || (len >= 8 && sil >= 0.6) || (len >= 22 && sil >= 0.2) || len >= MAX_SEC);
    if (cut) this.emit();
  }

  /** The utterance still in progress (for live previews), or null between utterances. */
  current(): { id: number; pcm: Float32Array; speechSec: number } | null {
    if (!this.seg) return null;
    return { id: this.segStart, pcm: concat(this.seg), speechSec: (this.speech * FRAME) / SR };
  }

  private threshold(): number {
    const n = Math.min(this.histN, this.hist.length);
    if (n < 10) return 0.004;
    const a = Array.from(this.hist.subarray(0, n)).sort((x, y) => x - y);
    const noise = a[Math.floor(n * 0.1)];
    const loud = a[Math.floor(n * 0.9)];
    // ~+10 dB over the noise floor, but never more than ~22 dB under the current speech level
    // (so word tails in a clean signal still count as pauses). The absolute floor only rejects
    // digital near-silence.
    return Math.max(0.0005, noise * 3.2, loud * 0.08);
  }

  private emit(): void {
    const seg = this.seg!;
    const trailing = Math.max(0, this.silence - 10); // keep 300 ms of tail
    const frames = seg.slice(0, seg.length - trailing);
    const speechSec = (this.speech * FRAME) / SR;
    const start = this.segStart / SR;
    const end = start + (frames.length * FRAME) / SR;
    this.seg = null;
    this.silence = 0;
    this.speech = 0;
    if (speechSec >= 0.3) this.onSegment(Math.max(0, start), end, concat(frames));
  }
}

/** Offline: split a whole clip into segments. */
export function segmentAll(pcm: Float32Array): { start: number; end: number; pcm: Float32Array }[] {
  const out: { start: number; end: number; pcm: Float32Array }[] = [];
  const s = new Segmenter((start, end, p) => out.push({ start, end, pcm: p }));
  const step = SR * 10;
  for (let i = 0; i < pcm.length; i += step) s.push(pcm.subarray(i, i + step));
  s.flush();
  return out;
}
