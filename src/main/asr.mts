// Local speech recognition: Cohere Transcribe (GGUF) running on transcribe.cpp.
import type { TranscribeModel, Session, Backend } from 'transcribe-cpp';
import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { loadSettings, findModel } from './store.mjs';
import { normalizeLevel } from './loudness.mjs';
import { checkVcRuntime, vcMessage } from './vcruntime.mjs';

type Lib = typeof import('transcribe-cpp');
let lib: Lib | null = null;
let model: TranscribeModel | null = null;
let session: Session | null = null;
let loadedKey = '';
let loading: Promise<void> | null = null;
let queue: Promise<unknown> = Promise.resolve();

export interface AsrStatus {
  state: 'no-model' | 'idle' | 'loading' | 'ready' | 'error';
  modelPath: string | null;
  backend?: string;
  device?: string;
  error?: string;
}
let status: AsrStatus = { state: 'idle', modelPath: null };
let onStatus: (s: AsrStatus) => void = () => {};
export function setStatusListener(fn: (s: AsrStatus) => void) { onStatus = fn; }
function setStatus(s: AsrStatus) { status = s; onStatus(s); }

export function getStatus(): AsrStatus {
  const path = findModel(loadSettings(), 'asr');
  if (!path) return { state: 'no-model', modelPath: null };
  if (status.modelPath !== path && status.state !== 'loading') return { state: 'idle', modelPath: path };
  return status;
}

/**
 * In a packaged app the native package sits in app.asar.unpacked, but transcribe-cpp
 * resolves it to the path inside app.asar, which LoadLibrary/dlopen cannot open.
 * Point it at the real file explicitly.
 */
function pointToUnpackedLibrary() {
  if (!app.isPackaged || process.env.TRANSCRIBE_LIBRARY) return;
  const base = path.join(process.resourcesPath, 'app.asar.unpacked', 'node_modules', '@transcribe-cpp');
  const file = process.platform === 'win32' ? 'transcribe.dll' : process.platform === 'darwin' ? 'libtranscribe.dylib' : 'libtranscribe.so';
  const prefix = `${process.platform}-${process.arch}-`;
  try {
    const dir = fs.readdirSync(base).find((d) => d.startsWith(prefix) && fs.existsSync(path.join(base, d, file)));
    if (dir) process.env.TRANSCRIBE_LIBRARY = path.join(base, dir, file);
  } catch { /* fall back to the package's own resolution */ }
}

async function getLib(): Promise<Lib> {
  if (!lib) {
    pointToUnpackedLibrary();
    lib = await import('transcribe-cpp');
  }
  return lib;
}

export async function listDevices(): Promise<string[]> {
  try {
    const l = await getLib();
    return (await l.getAvailableBackendsAsync()).map((b) => `${b.kind}: ${b.description || b.name}`);
  } catch (e) { return [`(error) ${(e as Error).message}`]; }
}

export function unload(): void {
  session?.dispose(); session = null;
  model?.dispose(); model = null;
  loadedKey = '';
  setStatus(getStatus().state === 'no-model' ? { state: 'no-model', modelPath: null } : { state: 'idle', modelPath: findModel(loadSettings(), 'asr') });
}

export async function ensureLoaded(): Promise<void> {
  const s = loadSettings();
  const path = findModel(s, 'asr');
  if (!path) { setStatus({ state: 'no-model', modelPath: null }); throw new Error('モデルファイル (.gguf) が見つかりません。設定から指定してください。'); }
  const key = `${path}|${s.backend}|${s.threads}`;
  if (model && key === loadedKey) return;
  if (loading) { await loading; return ensureLoaded(); }
  loading = (async () => {
    unloadQuiet();
    setStatus({ state: 'loading', modelPath: path });
    try {
      const vc = await checkVcRuntime();
      if (!vc.ok) throw new Error(vcMessage(vc));
      const l = await getLib();
      const m = await l.TranscribeModel.load(path, { backend: s.backend as Backend });
      model = m;
      session = m.createSession({ nThreads: s.threads || 0 });
      loadedKey = key;
      const d = m.device;
      setStatus({ state: 'ready', modelPath: path, backend: m.backend, device: d?.description || d?.name });
    } catch (e) {
      setStatus({ state: 'error', modelPath: path, error: (e as Error).message });
      throw e;
    }
  })();
  try { await loading; } finally { loading = null; }
}

/** Unload once the transcription in progress (if any) has finished, so a model swap never cuts one off. */
export function unloadWhenIdle(): Promise<void> {
  const job = queue.then(() => unload());
  queue = job.catch(() => {});
  return job;
}

function unloadQuiet() {
  session?.dispose(); session = null;
  model?.dispose(); model = null;
  loadedKey = '';
}

let inflight = 0;

/** Provisional transcript of speech still in progress. Skipped (null) whenever the model is busy,
 *  so live previews never delay final transcripts. */
export function transcribeIfIdle(pcm: Float32Array, language: string): Promise<string | null> {
  if (inflight > 0 || !model) return Promise.resolve(null);
  return transcribe(pcm, language);
}

/** Transcribe one mono 16 kHz clip. Calls are serialized: one model, one compute at a time. */
export function transcribe(pcm: Float32Array, language: string): Promise<string> {
  inflight++;
  const job = queue.then(async () => {
    await ensureLoaded();
    // A short silent lead-in/out keeps the model from dropping words at abrupt clip edges.
    const pad = 4000; // 250 ms
    const input = new Float32Array(pcm.length + pad * 2);
    input.set(normalizeLevel(pcm), pad);   // quiet or distant speech is raised to a steady level
    // Cohere Transcribe 2 always punctuates and has no switch for it (asking logs a warning).
    const pnc = model!.supports('pnc') ? { pnc: 'on' as const } : {};
    const r = await session!.run(input, { language, timestamps: 'none', ...pnc });
    return cleanup(r.text);
  }).finally(() => { inflight--; });
  queue = job.catch(() => {});
  return job;
}

/** The model "is eager to transcribe" noise; drop obvious junk. */
function cleanup(t: string): string {
  const s = t.replace(/<\|[^|]*\|>/g, '').trim();
  if (/^[\s.。、,!?！？…・-]*$/.test(s)) return '';
  return s;
}
