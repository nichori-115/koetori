// Local machine translation with Tencent Hy-MT3 1.8B (GGUF, Apache-2.0) on llama.cpp, in a separate utility process.
// A PLaMo GGUF still works if an organization points mtModelPath at one.
import { utilityProcess, type UtilityProcess } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSettings, findModel } from './store.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
let child: UtilityProcess | null = null;
let seq = 0;
const pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();
let loadedPath = '';
let loading: Promise<void> | null = null;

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
    child = null; loadedPath = '';
    for (const p of pending.values()) p.reject(new Error(`翻訳プロセスが終了しました (${code})`));
    pending.clear();
    if (status.state === 'ready' || status.state === 'loading') setStatus({ ...status, state: 'error', error: `翻訳プロセスが終了しました (${code})` });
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

export async function ensureLoaded(): Promise<void> {
  const p = findModel(loadSettings(), 'mt');
  if (!p) throw new Error('翻訳モデルがありません');
  if (loadedPath === p && child) return;
  if (loading) { await loading; return ensureLoaded(); }
  loading = (async () => {
    setStatus({ state: 'loading', modelPath: p });
    try {
      const r = await call({ type: 'load', modelPath: p });
      loadedPath = p;
      setStatus({ state: 'ready', modelPath: p, gpu: String(r.gpu ?? '') });
    } catch (e) {
      setStatus({ state: 'error', modelPath: p, error: (e as Error).message });
      throw e;
    }
  })();
  try { await loading; } finally { loading = null; }
}

export function unload(): void {
  child?.kill(); child = null; loadedPath = '';
}

export async function translate(text: string, to: string): Promise<string> {
  if (!text.trim()) return '';
  await ensureLoaded();
  const r = await call({ type: 'translate', text, to });
  return String(r.text ?? '');
}
