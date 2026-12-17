// Resumable, retrying model downloader. Uses Electron's net.fetch so the OS / corporate proxy applies.
import { net } from 'electron';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import * as store from './store.mjs';
import { fileNameOfUrl } from './models.mjs';

export interface DlState {
  kind: store.ModelKind;
  state: 'idle' | 'downloading' | 'retrying' | 'done' | 'error';
  got: number; total: number; bytesPerSec: number;
  error?: string; attempt?: number;
}

const states = new Map<store.ModelKind, DlState>();
const running = new Map<store.ModelKind, Promise<string>>();
const aborts = new Map<store.ModelKind, AbortController>();
let listener: (s: DlState) => void = () => {};
export function onProgress(fn: (s: DlState) => void) { listener = fn; }

export function getState(kind: store.ModelKind): DlState {
  return states.get(kind) ?? { kind, state: 'idle', got: 0, total: 0, bytesPerSec: 0 };
}
function set(kind: store.ModelKind, patch: Partial<DlState>) {
  const s = { ...getState(kind), ...patch };
  states.set(kind, s);
  listener(s);
}

export function cancel(kind: store.ModelKind) { aborts.get(kind)?.abort(); }

/** Cancel a running download and wait until it has let go, so the next download() starts afresh. */
export async function stop(kind: store.ModelKind): Promise<void> {
  const p = running.get(kind);
  if (!p) return;
  aborts.get(kind)?.abort();
  await p.catch(() => {});
  set(kind, { state: 'idle', error: undefined, got: 0, total: 0, bytesPerSec: 0 });
}

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((res, rej) => {
  const t = setTimeout(res, ms);
  signal.addEventListener('abort', () => { clearTimeout(t); rej(new Error('キャンセルしました')); }, { once: true });
});

/** Download (or resume) a model; resolves with the final path. Concurrent calls share one download. */
export function download(kind: store.ModelKind): Promise<string> {
  const existing = running.get(kind);
  if (existing) return existing;
  const ac = new AbortController();
  aborts.set(kind, ac);
  const p = (async () => {
    const url = store.modelDownloadUrl(kind);
    const name = fileNameOfUrl(url, `${kind}.gguf`);
    await fsp.mkdir(store.modelsDir(), { recursive: true });
    const dest = path.join(store.modelsDir(), name);
    let lastErr: Error | null = null;
    // Failed attempts in a row. A connection that moved the file forward before failing starts the
    // count (and the back-off) over, so a long download over a flaky line is not given up on.
    let strikes = 0;
    while (strikes < 30) {
      const before = await partSize(dest);
      try {
        await once(kind, url, dest, ac.signal);
        set(kind, { state: 'done', error: undefined });
        return dest;
      } catch (e) {
        if (ac.signal.aborted) { set(kind, { state: 'error', error: 'キャンセルしました' }); throw e; }
        lastErr = e as Error;
        if ((await partSize(dest)) - before >= PROGRESS_RESET) strikes = 0;
        strikes++;
        set(kind, { state: 'retrying', error: lastErr.message, attempt: strikes });
        await sleep(Math.min(60_000, 2000 * 2 ** Math.min(strikes - 1, 5)), ac.signal);
      }
    }
    set(kind, { state: 'error', error: lastErr?.message });
    throw lastErr;
  })().finally(() => { running.delete(kind); aborts.delete(kind); });
  running.set(kind, p);
  return p;
}

const partSize = (dest: string) => fsp.stat(dest + '.part').then((s) => s.size, () => 0);

// A connection can hang without an error, or crawl along at a few KB/s, and stay that way.
// Reconnecting (the download resumes where it stopped) usually gets a normal speed back.
const WATCH_MS = 30_000;               // judge the speed over this window
const MIN_BYTES_PER_WINDOW = 256 * 1024; // < ~8.5 KB/s over the window: reconnect
const PROGRESS_RESET = 8 * 1024 * 1024;

async function once(kind: store.ModelKind, url: string, dest: string, outer: AbortSignal) {
  const ac = new AbortController();
  const onOuter = () => ac.abort();
  outer.addEventListener('abort', onOuter, { once: true });
  let windowBytes = 0, windowStart = Date.now(), stalled = false;
  const watchdog = setInterval(() => {
    if (Date.now() - windowStart < WATCH_MS) return;
    if (windowBytes < MIN_BYTES_PER_WINDOW) { stalled = true; ac.abort(); }
    windowBytes = 0; windowStart = Date.now();
  }, 5000);
  try {
    await transfer(kind, url, dest, ac.signal, (n) => { windowBytes += n; });
  } catch (e) {
    if (stalled && !outer.aborted) throw new Error('通信が止まったので接続し直します');
    throw e;
  } finally {
    clearInterval(watchdog);
    outer.removeEventListener('abort', onOuter);
  }
}

async function transfer(kind: store.ModelKind, url: string, dest: string, signal: AbortSignal, onBytes: (n: number) => void) {
  const part = dest + '.part';
  const have = await partSize(dest);
  const res = await net.fetch(url, { signal, headers: have ? { Range: `bytes=${have}-` } : {} });
  if (res.status === 416 && have) {       // already complete
    await fsp.rename(part, dest);
    return;
  }
  if (res.status !== 200 && res.status !== 206) throw new Error(`HTTP ${res.status}`);
  if (!res.body) throw new Error('empty response');
  const resumed = res.status === 206;
  const len = Number(res.headers.get('content-length')) || 0;
  const total = resumed ? have + len : len;
  let got = resumed ? have : 0;
  set(kind, { state: 'downloading', got, total, error: undefined });
  const out = fs.createWriteStream(part, { flags: resumed ? 'a' : 'w' });
  const reader = res.body.getReader();
  let winStart = Date.now(), winBytes = 0, lastEmit = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      got += value.byteLength; winBytes += value.byteLength;
      onBytes(value.byteLength);
      if (!out.write(value)) await new Promise((r) => out.once('drain', r));
      const now = Date.now();
      if (now - lastEmit > 400) {
        const bps = winBytes / Math.max(0.001, (now - winStart) / 1000);
        if (now - winStart > 3000) { winStart = now; winBytes = 0; }
        lastEmit = now;
        set(kind, { state: 'downloading', got, total, bytesPerSec: bps });
      }
    }
  } finally {
    await new Promise<void>((r) => out.end(() => r()));
  }
  if (total && got < total) throw new Error('接続が途中で切れました');
  await fsp.rename(part, dest);
  set(kind, { got, total });
}
