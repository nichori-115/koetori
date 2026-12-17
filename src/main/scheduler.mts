// Priority scheduler and CPU thread sizing for local ASR + translation inference.
// Kept free of Electron so scheduling, backpressure, and thread rules can be unit-tested.

export type JobResult<T> =
  | { status: 'ok'; value: T; waitMs: number; runMs: number }
  | { status: 'skipped' };

/** True when a backend/device name indicates CPU execution (or unknown/not yet loaded). */
export function isCpuBackend(name?: string | null): boolean {
  if (!name) return true;
  return /^cpu/i.test(name.trim());
}

/**
 * Pick a safe CPU thread count for ggml-based engines (transcribe.cpp / llama.cpp).
 * Oversubscribing available logical CPUs causes severe spin-barrier contention in ggml,
 * especially on 2-core VMs/laptops where llama.cpp otherwise defaults to 4 threads.
 */
export function resolveThreads(configured: number, available: number, mathCores?: number): number {
  const avail = Math.max(1, Math.floor(available || 1));
  if (configured > 0) return Math.max(1, Math.floor(configured));
  // Reserve one logical CPU for real-time audio capture (AudioWorklet) and the OS when >= 2 CPUs exist,
  // so busy-spinning ggml compute threads never cause audio frame dropouts during recording.
  const usable = Math.max(1, avail - 1);
  if (mathCores && mathCores > 0) return Math.max(1, Math.min(Math.floor(mathCores), usable, 8));
  if (avail <= 4) return usable;
  return Math.min(8, Math.max(4, Math.floor(avail / 2)), usable);
}

type Lane = 'asr' | 'mt';
type QueueKind = 'asr-control' | 'asr-live' | 'mt-live' | 'asr-offline' | 'mt-offline';

interface QueuedJob {
  lane: Lane;
  kind: QueueKind;
  enqueuedAt: number;
  run: (waitMs: number) => Promise<void>;
  skip: () => void;
}

export interface SchedulerOptions {
  maxLiveAsrQueue?: number;
  maxLiveMtQueue?: number;
  shouldShareCpu?: () => boolean;
  now?: () => number;
}

export interface SchedulerStats {
  asrRunning: boolean;
  mtRunning: boolean;
  asrLiveQueued: number;
  mtLiveQueued: number;
  offlineQueued: number;
}

/**
 * Coordinates ASR and translation jobs:
 * - Strict priority: model control > live ASR > live MT > offline ASR > offline MT > live partial.
 * - Bounded waiting queues for live ASR and live MT (drop-oldest on overload so captions stay fresh).
 * - When both ASR and MT run on CPU, serializes them so their ggml thread pools never thrash each other.
 * - Cooperatively aborts an in-flight live preview (partial) as soon as a finalized live segment arrives.
 */
export class ComputeScheduler {
  private readonly maxLiveAsrQueue: number;
  private readonly maxLiveMtQueue: number;
  private shouldShareCpu: () => boolean;
  private readonly now: () => number;

  private readonly queues: Record<QueueKind, QueuedJob[]> = {
    'asr-control': [],
    'asr-live': [],
    'mt-live': [],
    'asr-offline': [],
    'mt-offline': [],
  };

  private asrRunning = false;
  private mtRunning = false;
  private activePartialAbort: AbortController | null = null;

  constructor(opts: SchedulerOptions = {}) {
    this.maxLiveAsrQueue = Math.max(1, opts.maxLiveAsrQueue ?? 2);
    this.maxLiveMtQueue = Math.max(1, opts.maxLiveMtQueue ?? 2);
    this.shouldShareCpu = opts.shouldShareCpu ?? (() => true);
    this.now = opts.now ?? (() => Date.now());
  }

  setShouldShareCpu(fn: () => boolean): void {
    this.shouldShareCpu = fn;
    this.pump();
  }

  poke(): void {
    this.pump();
  }

  stats(): SchedulerStats {
    return {
      asrRunning: this.asrRunning,
      mtRunning: this.mtRunning,
      asrLiveQueued: this.queues['asr-live'].length,
      mtLiveQueued: this.queues['mt-live'].length,
      offlineQueued: this.queues['asr-offline'].length + this.queues['mt-offline'].length,
    };
  }

  /** Run a model-lifecycle control operation (e.g. unload) as soon as the active ASR job ends. */
  enqueueAsrControl<T>(fn: () => Promise<T> | T): Promise<T> {
    this.abortPartial();
    return this.enqueueLossless('asr', 'asr-control', async () => fn());
  }

  /** Finalized live caption utterance. Highest inference priority; bounded drop-oldest queue. */
  enqueueAsrLive<T>(fn: () => Promise<T>): Promise<JobResult<T>> {
    this.abortPartial();
    return this.enqueueBounded('asr', 'asr-live', this.maxLiveAsrQueue, fn);
  }

  /** Provisional live preview. Only runs when completely idle; aborted if a final segment arrives. */
  tryAsrPartial<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<JobResult<T>> {
    const share = this.shouldShareCpu();
    if (
      this.asrRunning ||
      (share && this.mtRunning) ||
      this.queues['asr-control'].length > 0 ||
      this.queues['asr-live'].length > 0 ||
      this.queues['asr-offline'].length > 0 ||
      (share && this.queues['mt-live'].length > 0)
    ) {
      return Promise.resolve({ status: 'skipped' });
    }
    const ac = new AbortController();
    this.activePartialAbort = ac;
    this.asrRunning = true;
    const startedAt = this.now();
    return Promise.resolve()
      .then(() => (ac.signal.aborted ? (undefined as unknown as T) : fn(ac.signal)))
      .then((value): JobResult<T> => (
        ac.signal.aborted
          ? { status: 'skipped' }
          : { status: 'ok', value, waitMs: 0, runMs: Math.max(0, this.now() - startedAt) }
      ))
      .catch((err): JobResult<T> => {
        if (ac.signal.aborted) return { status: 'skipped' };
        throw err;
      })
      .finally(() => {
        if (this.activePartialAbort === ac) this.activePartialAbort = null;
        this.asrRunning = false;
        this.pump();
      });
  }

  /** Offline ASR (file import / post-recording refine). Lossless, yields to live captions. */
  enqueueAsrOffline<T>(fn: () => Promise<T>): Promise<T> {
    return this.enqueueLossless('asr', 'asr-offline', fn);
  }

  /** Live caption translation. Priority below live ASR; bounded drop-oldest queue. */
  enqueueMtLive<T>(fn: () => Promise<T>): Promise<JobResult<T>> {
    return this.enqueueBounded('mt', 'mt-live', this.maxLiveMtQueue, fn);
  }

  /** Offline translation (library translate / offline segment). Lossless, yields to live captions. */
  enqueueMtOffline<T>(fn: () => Promise<T>): Promise<T> {
    return this.enqueueLossless('mt', 'mt-offline', fn);
  }

  /** Drop all queued (not yet running) live translations, e.g. when target changes or captions clear. */
  clearLiveMt(): number {
    const q = this.queues['mt-live'];
    const n = q.length;
    while (q.length) q.shift()!.skip();
    return n;
  }

  private abortPartial(): void {
    if (this.activePartialAbort && !this.activePartialAbort.signal.aborted) {
      this.activePartialAbort.abort();
    }
  }

  private enqueueBounded<T>(
    lane: Lane,
    kind: 'asr-live' | 'mt-live',
    limit: number,
    fn: () => Promise<T>,
  ): Promise<JobResult<T>> {
    return new Promise<JobResult<T>>((resolve, reject) => {
      const q = this.queues[kind];
      while (q.length >= limit) q.shift()!.skip();
      q.push({
        lane,
        kind,
        enqueuedAt: this.now(),
        run: async (waitMs) => {
          const startedAt = this.now();
          try {
            const value = await fn();
            resolve({ status: 'ok', value, waitMs, runMs: Math.max(0, this.now() - startedAt) });
          } catch (err) {
            reject(err);
          }
        },
        skip: () => resolve({ status: 'skipped' }),
      });
      this.pump();
    });
  }

  private enqueueLossless<T>(
    lane: Lane,
    kind: 'asr-control' | 'asr-offline' | 'mt-offline',
    fn: () => Promise<T>,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.queues[kind].push({
        lane,
        kind,
        enqueuedAt: this.now(),
        run: async () => {
          try { resolve(await fn()); } catch (err) { reject(err); }
        },
        skip: () => reject(new Error('unexpected skip')),
      });
      this.pump();
    });
  }

  private pickNext(allowAsr: boolean, allowMt: boolean): QueuedJob | null {
    const order: QueueKind[] = ['asr-control', 'asr-live', 'mt-live', 'asr-offline', 'mt-offline'];
    for (const kind of order) {
      const isAsr = kind.startsWith('asr-');
      if (isAsr && !allowAsr) continue;
      if (!isAsr && !allowMt) continue;
      const q = this.queues[kind];
      if (q.length > 0) return q.shift()!;
    }
    return null;
  }

  private start(job: QueuedJob): void {
    if (job.lane === 'asr') this.asrRunning = true; else this.mtRunning = true;
    const waitMs = Math.max(0, this.now() - job.enqueuedAt);
    Promise.resolve()
      .then(() => job.run(waitMs))
      .finally(() => {
        if (job.lane === 'asr') this.asrRunning = false; else this.mtRunning = false;
        this.pump();
      });
  }

  private pump(): void {
    if (this.shouldShareCpu()) {
      if (this.asrRunning || this.mtRunning) return;
      const next = this.pickNext(true, true);
      if (next) this.start(next);
      return;
    }
    if (!this.asrRunning) {
      const nextAsr = this.pickNext(true, false);
      if (nextAsr) this.start(nextAsr);
    }
    if (!this.mtRunning) {
      const nextMt = this.pickNext(false, true);
      if (nextMt) this.start(nextMt);
    }
  }
}

/** Shared scheduler instance used by asr.mts and translate.mts in the main process. */
export const compute = new ComputeScheduler();
