// Local machine translation with Tencent Hy-MT3 1.8B (GGUF, Apache-2.0) on llama.cpp, in a separate utility process.
// A PLaMo GGUF still works if an organization points mtModelPath at one.
import { utilityProcess, type UtilityProcess } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSettings, findModel } from './store.mjs';
import { compute, isCpuBackend } from './scheduler.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
let child: UtilityProcess | null = null;
let seq = 0;
const pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();
let loadedKey = '';
let loading: Promise<void> | null = null;
let intentionalKill = false;

export type MtState = 'off' | 'no-model' | 'idle' | 'loading' | 'ready' | 'error';
export interface MtStatus { state: MtState; modelPath: string | null; gpu?: string; error?: string }
let status: MtStatus = { state: 'idle', modelPath: null };
let onStatus: (s: MtStatus) => void = () => {};
export function setStatusListener(fn: (s: MtStatus) => void) { onStatus = fn; }
function setStatus(s: MtStatus) { status = s; onStatus(s); }

export function getStatus(): MtStatus {
  const s = loadSettings();
  const p = findModel(s, 'mt');
  if (s.translateTo === 'off') return { state: 'off', modelPath: p };
  if (!p) return { state: 'no-model', modelPath: null };
  if (status.modelPath !== p && status.state !== 'loading') return { state: 'idle', modelPath: p };
  return status;
}

function worker(): UtilityProcess {
  if (child) return child;
  const c = utilityProcess.fork(path.join(here, 'mt-worker.mjs'), [], { serviceName: 'Koetori Translate' });
  c.on('message', (m: { id: number; ok: boolean; error?: string }) => {
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    if (m.ok) p.resolve(m as unknown as Record<string, unknown>); else p.reject(new Error(m.error));
  });
  c.on('exit', (code) => {
    const planned = intentionalKill;
    intentionalKill = false;
    child = null; loadedKey = '';
    for (const p of pending.values()) p.reject(new Error(`翻訳プロセスが終了しました (${code})`));
    pending.clear();
    if (!planned && (status.state === 'ready' || status.state === 'loading')) {
      setStatus({ ...status, state: 'error', error: `翻訳プロセスが終了しました (${code})` });
    }
  });
  child = c;
  return c;
}

function call(msg: Record<string, unknown>): Promise<Record<string, unknown>> {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    worker().postMessage({ ...msg, id });
  });
}

export function isOnCpu(): boolean {
  return status.state !== 'ready' || isCpuBackend(status.gpu);
}

export async function ensureLoaded(): Promise<void> {
  const s = loadSettings();
  const p = findModel(s, 'mt');
  if (!p) throw new Error('翻訳モデルがありません');
  const key = `${p}|${s.threads}`;
  if (loadedKey === key && child) return;
  if (loading) { await loading; return ensureLoaded(); }
  loading = (async () => {
    setStatus({ state: 'loading', modelPath: p });
    try {
      const r = await call({ type: 'load', modelPath: p, threads: s.threads });
      loadedKey = key;
      setStatus({ state: 'ready', modelPath: p, gpu: String(r.gpu ?? '') });
      compute.poke();
    } catch (e) {
      setStatus({ state: 'error', modelPath: p, error: (e as Error).message });
      throw e;
    }
  })();
  try { await loading; } finally { loading = null; }
}

export function clearLiveQueue(): void {
  compute.clearLiveMt();
}

export function unload(): void {
  compute.clearLiveMt();
  if (child) {
    intentionalKill = true;
    child.kill();
    child = null;
  }
  loadedKey = '';
  const s = loadSettings();
  const p = findModel(s, 'mt');
  if (s.translateTo === 'off') setStatus({ state: 'off', modelPath: p });
  else if (!p) setStatus({ state: 'no-model', modelPath: null });
  else setStatus({ state: 'idle', modelPath: p });
}

export type LiveMtResult =
  | { status: 'ok'; text: string; waitMs: number; runMs: number }
  | { status: 'skipped' };

/** Live caption translation: runs below live ASR priority with a bounded queue so translation never delays speech recognition. */
export async function translateLive(text: string, to: string): Promise<LiveMtResult> {
  if (!text.trim()) return { status: 'skipped' };
  const res = await compute.enqueueMtLive(async () => {
    const st = loadSettings();
    if (st.translateTo !== to || !findModel(st, 'mt')) return null;
    await ensureLoaded();
    const r = await call({ type: 'translate', text, to });
    return String(r.text ?? '');
  });
  if (res.status === 'skipped' || res.value === null) return { status: 'skipped' };
  return { status: 'ok', text: res.value, waitMs: res.waitMs, runMs: res.runMs };
}

/** Offline translation (library translate / offline segment): lossless, yields to live captions. */
export async function translate(text: string, to: string): Promise<string> {
  if (!text.trim()) return '';
  return compute.enqueueMtOffline(async () => {
    await ensureLoaded();
    const r = await call({ type: 'translate', text, to });
    return String(r.text ?? '');
  });
}
