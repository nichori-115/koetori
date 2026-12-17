export type RecStatus = 'recording' | 'pending' | 'transcribing' | 'done' | 'error';
export interface Segment { start: number; end: number; text: string; tr?: string; trLang?: string }
export interface RecordingMeta {
  id: string; title: string; createdAt: string; durationSec: number;
  source: 'mic' | 'system' | 'mix' | 'import'; audioFile: string; language: string;
  status: RecStatus; error?: string; segments: Segment[];
}
export interface Settings {
  modelPath: string; asrModel: 'standard' | 'nano'; language: string; backend: 'auto' | 'cpu' | 'vulkan' | 'cuda' | 'metal';
  threads: number; liveTranscribe: boolean; micDeviceId: string;
  micNoiseSuppression: boolean; micAutoGain: boolean; source: 'mic' | 'system' | 'mix';
  translateTo: string; mtModelPath: string; translateAccepted: boolean;
}
export interface AsrStatus {
  state: 'no-model' | 'idle' | 'loading' | 'ready' | 'error';
  modelPath: string | null; backend?: string; device?: string; error?: string;
}
export interface DlState { kind: 'asr' | 'mt'; state: 'idle' | 'downloading' | 'retrying' | 'done' | 'error'; got: number; total: number; bytesPerSec: number; error?: string; attempt?: number }
export interface MtStatus { state: 'off' | 'no-model' | 'idle' | 'loading' | 'ready' | 'error'; modelPath: string | null; gpu?: string; error?: string }
export type LiveSegmentResult =
  | { status: 'ok'; segment: Segment; waitMs: number; runMs: number; audioSec: number }
  | { status: 'empty'; waitMs: number; runMs: number; audioSec: number }
  | { status: 'skipped' };
export type LiveTranslateResult =
  | { status: 'ok'; tr: string; trLang: string; waitMs: number; runMs: number }
  | { status: 'skipped' };
type Fmt = 'txt' | 'txt-ts' | 'md' | 'srt';
export interface Api {
  platform: string;
  getSettings(): Promise<Settings>;
  setSettings(p: Partial<Settings>): Promise<Settings>;
  asrStatus(): Promise<AsrStatus>;
  asrLoad(): Promise<AsrStatus>;
  asrDevices(): Promise<string[]>;
  pickModel(): Promise<string | null>;
  openModelsDir(): Promise<void>;
  dlState(kind: 'asr' | 'mt'): Promise<DlState>;
  dlStart(kind: 'asr' | 'mt'): Promise<void>;
  dlCancel(kind: 'asr' | 'mt'): Promise<void>;
  mtStatus(): Promise<MtStatus>;
  mtSetTarget(to: string, accepted?: boolean): Promise<Settings>;
  clearLiveMt(): Promise<void>;
  pin(): Promise<boolean>;
  screenAccess(): Promise<string>;
  openScreenSettings(): Promise<void>;
  log(line: string): void;
  translateRecording(id: string): Promise<RecordingMeta>;
  translateLive(id: string, start: number, end: number, text: string, language: string, to: string): Promise<LiveTranslateResult>;
  transcribeLiveSegment(id: string, start: number, end: number, pcm: Float32Array, language: string): Promise<LiveSegmentResult>;
  transcribeSegment(id: string, start: number, end: number, pcm: Float32Array, language: string): Promise<Segment | null>;
  transcribePartial(pcm: Float32Array, language: string): Promise<string | null>;
  list(): Promise<RecordingMeta[]>;
  get(id: string): Promise<RecordingMeta>;
  begin(source: Settings['source']): Promise<RecordingMeta>;
  append(id: string, pcm16: Uint8Array): void;
  end(id: string): Promise<RecordingMeta>;
  setStatus(id: string, s: RecStatus, error?: string): Promise<RecordingMeta>;
  setDuration(id: string, sec: number): Promise<RecordingMeta>;
  clearSegments(id: string, language: string): Promise<RecordingMeta>;
  rename(id: string, title: string): Promise<RecordingMeta>;
  updateSegment(id: string, index: number, text: string): Promise<RecordingMeta>;
  replaceSegments(id: string, expected: string[], segments: Segment[]): Promise<{ replaced: boolean; meta: RecordingMeta }>;
  remove(id: string): Promise<void>;
  readAudio(id: string): Promise<Uint8Array>;
  importDialog(): Promise<RecordingMeta[]>;
  importFiles(files: File[]): Promise<RecordingMeta[]>;
  exportText(id: string, fmt: Fmt): Promise<string | null>;
  exportAudio(id: string): Promise<string | null>;
  text(id: string, fmt: Fmt): Promise<string>;
  reveal(id: string): Promise<void>;
  onAsrStatus(fn: (s: AsrStatus) => void): () => void;
  onDownloadProgress(fn: (p: DlState) => void): () => void;
  onMtStatus(fn: (s: MtStatus) => void): () => void;
  onTranslateProgress(fn: (id: string, done: number, total: number) => void): () => void;
  onHotkey(fn: () => void): () => void;
}
declare global { interface Window { api: Api } }
