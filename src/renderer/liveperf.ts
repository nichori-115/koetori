// Tracks live-caption inference speed, backlog/recovery state, partial throttling,
// and when to suggest switching from the standard 2B model to the lighter Nano model.
// Kept free of DOM/Electron so it can be unit-tested.

export interface NanoSuggestionContext {
  asrModel: 'standard' | 'nano';
  explicitModelPath: string;
  loadedModelPath: string | null;
  downloadingAsr: boolean;
  isCpuBackend: boolean;
  translateEnabled: boolean;
}

interface Sample {
  rtf: number | null; // null for clips too short for reliable RTF
  waitMs: number;
  at: number;
}

const WINDOW = 5;
const MIN_AUDIO_FOR_RTF = 0.8;
const LAG_DECAY_MS = 20_000;
const MT_SKIP_DECAY_MS = 15_000;

export class LivePerfTracker {
  private samples: Sample[] = [];
  private cleanStreak = 0;
  private slowWaitStreak = 0;
  private totalAsrSkips = 0;
  private totalMtSkips = 0;
  private lastAsrSkipAt = 0;
  private lastMtSkipAt = 0;
  private lastLagAt = 0;
  private nanoDismissed = false;

  recordAsrOk(audioSec: number, runMs: number, waitMs: number, now = Date.now()): void {
    const rtf = audioSec >= MIN_AUDIO_FOR_RTF ? runMs / (audioSec * 1000) : null;
    this.samples.push({ rtf, waitMs, at: now });
    if (this.samples.length > WINDOW) this.samples.shift();

    const slow = waitMs >= 3000 || (rtf !== null && rtf >= 0.9);
    if (slow) {
      this.cleanStreak = 0;
      this.lastLagAt = now;
    } else if (waitMs < 1500 && (rtf === null || rtf < 0.75)) {
      this.cleanStreak++;
      // Two clean fast segments in a row indicate live captions have recovered.
      if (this.cleanStreak >= 2) {
        this.lastLagAt = 0;
        this.lastAsrSkipAt = 0;
      }
    } else {
      this.cleanStreak = 0;
    }

    if (waitMs >= 2500) this.slowWaitStreak++;
    else this.slowWaitStreak = 0;
  }

  recordAsrSkipped(now = Date.now()): void {
    this.totalAsrSkips++;
    this.lastAsrSkipAt = now;
    this.lastLagAt = now;
    this.cleanStreak = 0;
  }

  recordMtOk(_now = Date.now()): void {
    this.lastMtSkipAt = 0;
  }

  recordMtSkipped(now = Date.now()): void {
    this.totalMtSkips++;
    this.lastMtSkipAt = now;
  }

  dismissNano(): void {
    this.nanoDismissed = true;
  }

  /** Reset measurements (e.g. after switching ASR model). Keeps dismiss state unless specified. */
  reset(clearDismiss = false): void {
    this.samples = [];
    this.cleanStreak = 0;
    this.slowWaitStreak = 0;
    this.totalAsrSkips = 0;
    this.totalMtSkips = 0;
    this.lastAsrSkipAt = 0;
    this.lastMtSkipAt = 0;
    this.lastLagAt = 0;
    if (clearDismiss) this.nanoDismissed = false;
  }

  averageRtf(): number | null {
    const valid = this.samples.map((s) => s.rtf).filter((v): v is number => v !== null);
    if (!valid.length) return null;
    return valid.reduce((a, b) => a + b, 0) / valid.length;
  }

  isLagging(pendingAsr: number, now = Date.now()): boolean {
    if (pendingAsr >= 2) return true;
    if (this.lastAsrSkipAt > 0 && now - this.lastAsrSkipAt < LAG_DECAY_MS) return true;
    if (this.lastLagAt > 0 && now - this.lastLagAt < LAG_DECAY_MS) return true;
    const avg = this.averageRtf();
    return avg !== null && this.validRtfCount() >= 2 && avg >= 0.9;
  }

  isMtSkippedRecently(now = Date.now()): boolean {
    return this.lastMtSkipAt > 0 && now - this.lastMtSkipAt < MT_SKIP_DECAY_MS;
  }

  /**
   * Pause provisional partials whenever final segments are waiting or CPU is close to saturation,
   * so all compute goes to keeping finalized captions on time. Automatically re-enables on recovery.
   */
  allowPartial(pendingAsr: number, now = Date.now()): boolean {
    if (pendingAsr > 0) return false;
    if (this.isLagging(pendingAsr, now)) return false;
    const avg = this.averageRtf();
    if (avg !== null && this.validRtfCount() >= 2 && avg >= 0.65) return false;
    return true;
  }

  /** Suggest switching to Nano when running the standard model and sustained lag or drops occurred. */
  shouldSuggestNano(ctx: NanoSuggestionContext): boolean {
    if (this.nanoDismissed) return false;
    if (ctx.asrModel !== 'standard') return false;
    if (ctx.explicitModelPath) return false;
    if (ctx.downloadingAsr) return false;
    if (ctx.loadedModelPath && /nano/i.test(ctx.loadedModelPath.split(/[\\/]/).pop() ?? '')) return false;

    if (this.totalAsrSkips >= 1) return true;
    const avg = this.averageRtf();
    if (avg !== null && this.validRtfCount() >= 3 && avg >= 0.85) return true;
    if (ctx.isCpuBackend && ctx.translateEnabled && (this.totalMtSkips >= 2 || this.slowWaitStreak >= 3)) return true;
    return false;
  }

  private validRtfCount(): number {
    let n = 0;
    for (const s of this.samples) if (s.rtf !== null) n++;
    return n;
  }
}
