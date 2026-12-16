// Recording library + settings, stored as plain files under userData.
import { app, shell } from 'electron';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { DEFAULT_ASR_MODEL_URL, NANO_ASR_MODEL_URL, type AsrSize, asrSizesToKeep, isAsrModelFile, pickAsrModel, staleAsrFiles } from './models.mjs';

export type RecStatus = 'recording' | 'pending' | 'transcribing' | 'done' | 'error';
export interface Segment { start: number; end: number; text: string; tr?: string; trLang?: string }
export interface RecordingMeta {
  id: string;
  title: string;
  createdAt: string;
  durationSec: number;
  source: 'mic' | 'system' | 'mix' | 'import';
  audioFile: string;           // file name inside the recording folder
  language: string;
  status: RecStatus;
  error?: string;
  segments: Segment[];
}

export interface Settings {
  modelPath: string;           // '' = auto-detect
  asrModel: AsrSize;           // which Cohere Transcribe 2 to download and prefer
  language: string;
  backend: 'auto' | 'cpu' | 'vulkan' | 'cuda' | 'metal';
  threads: number;             // 0 = library default
  liveTranscribe: boolean;
  micDeviceId: string;
  micNoiseSuppression: boolean; // Chromium noise suppression on the mic (can clip consonants)
  micAutoGain: boolean;         // Chromium automatic gain control on the mic
  source: 'mic' | 'system' | 'mix';
  translateTo: string;         // 'off' | 'en' | 'ja' | 'zh-hans' | 'zh-hant' | 'ko' ...
  mtModelPath: string;
  translateAccepted: boolean;  // legacy (PLaMo license gate); no longer required
}

const DEFAULTS: Settings = {
  modelPath: '', asrModel: 'standard', language: 'ja', backend: 'auto', threads: 0,
  liveTranscribe: true, micDeviceId: '', micNoiseSuppression: true, micAutoGain: true, source: 'system',
  translateTo: 'off', mtModelPath: '', translateAccepted: false,
};

export const SAMPLE_RATE = 16000;

/** Folder next to the installed exe (portable exe: the folder it was launched from). */
export function exeDir(): string {
  return process.env.PORTABLE_EXECUTABLE_DIR || path.dirname(process.execPath);
}

/** Company-wide defaults that IT can drop next to the exe: koetori.config.json */
type OrgConfig = Partial<Settings> & { modelDownloadUrl?: string; nanoModelDownloadUrl?: string; translateModelDownloadUrl?: string };
function orgConfig(): OrgConfig {
  const files = [exeDir(), path.join(exeDir(), 'resources')].map((d) => path.join(d, 'koetori.config.json'));
  if (process.env.KOETORI_CONFIG) files.unshift(process.env.KOETORI_CONFIG);
  for (const f of files) {
    try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { /* not present */ }
  }
  return {};
}

export type ModelKind = 'asr' | 'mt';
export function modelDownloadUrl(kind: ModelKind): string {
  const o = orgConfig();
  if (kind === 'asr') {
    return loadSettings().asrModel === 'nano'
      ? o.nanoModelDownloadUrl || NANO_ASR_MODEL_URL
      : o.modelDownloadUrl || DEFAULT_ASR_MODEL_URL;
  }
  return o.translateModelDownloadUrl || 'https://huggingface.co/tencent/Hy-MT3-1.8B-GGUF/resolve/main/Hy-MT3-1.8B-Q4_K_M.gguf';
}

const root = () => app.getPath('userData');
const recDir = () => path.join(root(), 'recordings');
export const modelsDir = () => path.join(root(), 'models');
const settingsFile = () => path.join(root(), 'settings.json');

export function loadSettings(): Settings {
  let user: Partial<Settings> = {};
  try { user = JSON.parse(fs.readFileSync(settingsFile(), 'utf8')); } catch { /* first run */ }
  const org = orgConfig();
  delete org.modelDownloadUrl;
  delete org.nanoModelDownloadUrl;
  delete org.translateModelDownloadUrl;
  const merged = { ...DEFAULTS, ...org, ...user };
  if (merged.source !== 'mic' && merged.source !== 'system' && merged.source !== 'mix') merged.source = DEFAULTS.source;
  if (merged.asrModel !== 'standard' && merged.asrModel !== 'nano') merged.asrModel = DEFAULTS.asrModel;
  return merged;
}

export function saveSettings(patch: Partial<Settings>): Settings {
  const s = { ...loadSettings(), ...patch };
  fs.mkdirSync(root(), { recursive: true });
  fs.writeFileSync(settingsFile(), JSON.stringify(s, null, 2));
  return s;
}

/** Candidate model files: explicit setting, then <exe>/models, then userData/models. */
export function findModel(s: Settings, kind: ModelKind = 'asr'): string | null {
  const explicit = kind === 'asr' ? s.modelPath : s.mtModelPath;
  if (explicit && fs.existsSync(explicit)) return explicit;
  const dirs = [path.join(exeDir(), 'models'), modelsDir()];
  const list = (dir: string, keep: (n: string) => boolean) => {
    try { return fs.readdirSync(dir).filter(keep).sort().map((n) => path.join(dir, n)); } catch { return []; /* missing dir */ }
  };
  // ASR: the wanted size wins, then any current model, then an obsolete one, so a finished download takes over at once.
  if (kind === 'asr') return pickAsrModel(dirs.flatMap((d) => list(d, isAsrModelFile)), s.asrModel);
  for (const dir of dirs) {
    const f = list(dir, (n) => n.toLowerCase().endsWith('.gguf') && /hy-mt|plamo/i.test(n));
    if (f.length) return f[0];
  }
  return null;
}

/**
 * Delete the app's own copies of ASR models that are no longer needed: obsolete models, and the other size
 * once the wanted one is in use. Only under userData/models, never a file the user picked or one IT placed
 * next to the exe. Call it with the model unloaded: Windows cannot delete a memory-mapped file. A file that
 * is still locked stays and is retried on the next start.
 */
export async function pruneStaleAsrModels(s: Settings = loadSettings()): Promise<string[]> {
  const keepSizes = asrSizesToKeep(findModel(s, 'asr'), s.asrModel);
  if (!keepSizes) return [];
  let names: string[] = [];
  try { names = await fsp.readdir(modelsDir()); } catch { return []; }
  const removed: string[] = [];
  for (const n of staleAsrFiles(names, keepSizes, [s.modelPath])) {
    try { await fsp.unlink(path.join(modelsDir(), n)); removed.push(n); } catch { /* locked or gone */ }
  }
  return removed;
}

// ---------- recordings ----------

const metaPath = (id: string) => path.join(recDir(), id, 'meta.json');
const writeQueue = new Map<string, Promise<void>>();

export async function readMeta(id: string): Promise<RecordingMeta> {
  return JSON.parse(await fsp.readFile(metaPath(id), 'utf8'));
}

/** Serialized read-modify-write so concurrent segment updates never clobber each other. */
export function updateMeta(id: string, fn: (m: RecordingMeta) => void): Promise<RecordingMeta> {
  let out!: RecordingMeta;
  const prev = writeQueue.get(id) ?? Promise.resolve();
  const next = prev.then(async () => {
    const m = await readMeta(id);
    fn(m);
    const tmp = metaPath(id) + '.tmp';
    await fsp.writeFile(tmp, JSON.stringify(m, null, 2));
    await fsp.rename(tmp, metaPath(id));
    out = m;
  });
  writeQueue.set(id, next.catch(() => {}));
  return next.then(() => out);
}

export async function listRecordings(): Promise<RecordingMeta[]> {
  await fsp.mkdir(recDir(), { recursive: true });
  const ids = await fsp.readdir(recDir());
  const metas = await Promise.all(ids.map((id) => readMeta(id).catch(() => null)));
  return metas.filter((m): m is RecordingMeta => !!m)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function newId(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${crypto.randomBytes(2).toString('hex')}`;
}

function defaultTitle(d = new Date()): string {
  return d.toLocaleString('ja-JP', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

export async function createRecording(init: Pick<RecordingMeta, 'source' | 'language' | 'audioFile' | 'status'> & { title?: string }): Promise<RecordingMeta> {
  const id = newId();
  await fsp.mkdir(path.join(recDir(), id), { recursive: true });
  const m: RecordingMeta = {
    id, title: init.title || defaultTitle(), createdAt: new Date().toISOString(), durationSec: 0,
    source: init.source, audioFile: init.audioFile, language: init.language, status: init.status, segments: [],
  };
  await fsp.writeFile(metaPath(id), JSON.stringify(m, null, 2));
  return m;
}

export const audioPath = (m: RecordingMeta) => path.join(recDir(), m.id, m.audioFile);

export async function trashRecording(id: string): Promise<void> {
  await shell.trashItem(path.join(recDir(), id));
}

// ---------- streaming WAV writer (16 kHz mono PCM16) ----------

function wavHeader(dataBytes: number): Buffer {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + dataBytes, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(SAMPLE_RATE, 24); h.writeUInt32LE(SAMPLE_RATE * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(dataBytes, 40);
  return h;
}

interface OpenWav { fd: fsp.FileHandle; bytes: number; chain: Promise<void> }
const openWavs = new Map<string, OpenWav>();

export async function wavOpen(m: RecordingMeta): Promise<void> {
  const fd = await fsp.open(audioPath(m), 'w');
  await fd.write(wavHeader(0), 0, 44, 0);
  openWavs.set(m.id, { fd, bytes: 0, chain: Promise.resolve() });
}

export function wavAppend(id: string, pcm16: Uint8Array): void {
  const w = openWavs.get(id);
  if (!w) return;
  w.chain = w.chain.then(async () => {
    await w.fd.write(pcm16, 0, pcm16.byteLength, 44 + w.bytes);
    w.bytes += pcm16.byteLength;
  });
}

/** Patch the header with the final size. Returns duration in seconds. */
export async function wavClose(id: string): Promise<number> {
  const w = openWavs.get(id);
  if (!w) return 0;
  await w.chain;
  await w.fd.write(wavHeader(w.bytes), 0, 44, 0);
  await w.fd.close();
  openWavs.delete(id);
  return w.bytes / 2 / SAMPLE_RATE;
}

/** On startup: recordings left in 'recording' state (crash / forced quit) get their header repaired. */
export async function repairInterrupted(): Promise<void> {
  for (const m of await listRecordings()) {
    if (m.status !== 'recording') continue;
    try {
      const p = audioPath(m);
      const size = (await fsp.stat(p)).size;
      const data = Math.max(0, size - 44) & ~1;
      const fd = await fsp.open(p, 'r+');
      await fd.write(wavHeader(data), 0, 44, 0);
      await fd.close();
      await updateMeta(m.id, (x) => { x.durationSec = data / 2 / SAMPLE_RATE; x.status = 'pending'; });
    } catch {
      await updateMeta(m.id, (x) => { x.status = 'error'; x.error = '録音が中断されました'; }).catch(() => {});
    }
  }
}
