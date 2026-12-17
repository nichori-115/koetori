import type { RecordingMeta, Settings, AsrStatus, Segment, DlState, MtStatus } from './types.js';
import { Capture, type CaptureSource, TestAudioBuffer, classifyCaptureError, encodeWav, toPcm16, decodeToMono16k, listMics, mimeFor, SR } from './audio.js';
import { Segmenter, segmentAll } from './segmenter.js';
import { targetAfterLanguageChange, languageAfterTargetChange } from './langpair.js';
import { asrModelLabel } from './modellabel.js';
import { LivePerfTracker } from './liveperf.js';

const VC_REDIST_URL = 'https://aka.ms/vs/17/release/vc_redist.x64.exe';

const api = window.api;
const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector(sel) as T;

function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...kids: (Node | string | null | false | undefined)[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') el.className = String(v);
    else if (k === 'style') el.setAttribute('style', String(v));
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v as EventListener);
    else if (v !== undefined && v !== false) (el as unknown as Record<string, unknown>)[k] = v;
  }
  for (const c of kids) if (c !== null && c !== false && c !== undefined) el.append(c);
  return el;
}
function svg(inner: string, cls = ''): SVGElement {
  const t = document.createElement('template');
  t.innerHTML = `<svg viewBox="0 0 24 24" class="${cls}">${inner}</svg>`;
  return t.content.firstElementChild as SVGElement;
}
const ICON = {
  caption: '<rect x="3" y="4.5" width="18" height="13" rx="3"/><path d="M8 21l3-3.5M7 9.5h4M13 9.5h4M7 13h7M16 13h1"/>',
  download: '<path d="M12 4v11M7.5 10.5L12 15l4.5-4.5M5 19.5h14"/>',
  wave: '<path d="M4 12h1.5M7.5 8v8M11 5v14M14.5 9v6M18 7v10M20.5 12h-.5"/>',
  warn: '<path d="M12 4l9 16H3zM12 10v4.5M12 17.3v.2"/>',
};

const fmtTime = (sec: number) => {
  sec = Math.max(0, Math.floor(sec));
  const hh = Math.floor(sec / 3600), mm = Math.floor((sec % 3600) / 60), ss = sec % 60;
  const p = (n: number) => String(n).padStart(2, '0');
  return hh ? `${hh}:${p(mm)}:${p(ss)}` : `${p(mm)}:${p(ss)}`;
};
const fmtDate = (iso: string) => new Date(iso).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const gb = (b: number) => (b / 1e9).toFixed(2);
const SOURCE_LABEL = { mic: 'マイク', system: 'PC音声', mix: 'マイク+PC音声', import: '読み込み' } as const;
const STATUS_LABEL = { recording: '録音中', pending: '未処理', transcribing: '文字起こし中', done: '', error: 'エラー' } as const;

let toastTimer = 0;
function toast(msg: string, ms = 3000) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (t.hidden = true), ms);
}

// ---------------- state ----------------
let settings: Settings;
let asr: AsrStatus = { state: 'idle', modelPath: null };
let mt: MtStatus = { state: 'off', modelPath: null };
const dls: Record<'asr' | 'mt', DlState> = {
  asr: { kind: 'asr', state: 'idle', got: 0, total: 0, bytesPerSec: 0 },
  mt: { kind: 'mt', state: 'idle', got: 0, total: 0, bytesPerSec: 0 },
};
let recordings: RecordingMeta[] = [];
let view: 'live' | 'library' = 'live';
let selectedId: string | null = null;
let current: RecordingMeta | null = null;
let audioUrl: string | null = null;
const jobs = new Map<string, { done: number; total: number; label: string }>();

// Live captions run continuously from the chosen source (system audio, mic, or both).
// Recording is a separate layer on top: it saves the same audio + transcript to the library.
interface Caption { at: number; text: string; tr?: string; pending?: boolean }
interface RecState { meta: RecordingMeta; startSample: number; samples: number; pending: number; failed: string | null; liveOk: boolean }
const listener = {
  cap: null as Capture | null, seg: null as Segmenter | null,
  running: false, starting: false, userPaused: false,
  sample: 0, pending: 0, error: '', timer: 0,
  needsPermission: false, retryTimer: 0, retries: 0,
};
let captions: Caption[] = [];
// Provisional text of the utterance still being spoken (re-transcribed about once a second).
let partial: { id: number; at: number; text: string } | null = null;
let partialBusy = false;
let partialLen = 0;
let rec: RecState | null = null;
const livePerf = new LivePerfTracker();
let lastLagState = false;
let lastMtSkipState = false;
let lastSkipLogAt = 0;

const asrReady = () => asr.state !== 'no-model';
const srcName = () => (settings.source === 'mic' ? 'マイク' : settings.source === 'mix' ? 'マイク+PC音声' : 'PC音声');
const micProcessing = () => ({ noiseSuppression: settings.micNoiseSuppression, autoGainControl: settings.micAutoGain });

// ---------------- status bar ----------------
function renderStatus() {
  const dot = $('#sdot'), text = $('#stext'), right = $('#sright');
  $('#smeter').hidden = !listener.running;
  text.replaceChildren();
  const set = (cls: string, msg: string, link?: [string, () => void]) => {
    dot.className = `sdot ${cls}`;
    text.append(msg);
    if (link) text.append(h('a', { onclick: link[1] }, link[0]));
  };
  const d = dls.asr;
  if (rec) set('rec', `録音中 ${fmtTime(rec.samples / SR)}`);
  else if (d.state === 'downloading' && !asrReady()) set('warn', `音声認識モデルを準備中 ${pct(d)}%`);
  else if (d.state === 'retrying' && !asrReady()) set('warn', `接続を再試行しています（${d.attempt}回目）…`);
  else if (d.state === 'error' && !asrReady()) set('err', `モデルの取得に失敗: ${d.error ?? ''}`, ['再試行', () => api.dlStart('asr')]);
  else if (asr.state === 'no-model') set('err', '音声認識モデルがありません', ['ダウンロード', () => api.dlStart('asr')]);
  else if (asr.state === 'loading') set('warn', 'モデルを読み込み中…');
  else if (asr.state === 'error' && /Visual C\+\+/.test(asr.error ?? '')) {
    set('err', 'Visual C++ ランタイムが必要です', ['ダウンロード', () => { window.open(VC_REDIST_URL); }]);
  }
  else if (asr.state === 'error') set('err', 'モデル読込エラー', ['詳細', openSettings]);
  else if (listener.needsPermission) set('err', 'スピーカー音声の収録が許可されていません', ['設定を開く', () => api.openScreenSettings()]);
  else if (listener.error) set('err', `${srcName()}の音声を取得できません`, ['再試行', () => { listener.userPaused = false; listener.retries = 0; startListening(); }]);
  else if (listener.starting) set('warn', '起動中…');
  else if (listener.running) {
    // While a newer model downloads in the background, captions keep running on the current one.
    const upgrading = d.state === 'downloading' ? ` · 音声認識モデルを取得中 ${pct(d)}%` : '';
    const job = [...jobs.values()][0];
    const now = Date.now();
    const lagging = livePerf.isLagging(listener.pending, now);
    const mtSkipped = settings.translateTo !== 'off' && livePerf.isMtSkippedRecently(now);
    lastLagState = lagging;
    lastMtSkipState = mtSkipped;
    if (lagging) {
      set('warn', (job ? `実行中 · 字幕が遅延中 · ${job.label} ${job.done}/${job.total}` : '実行中 · 字幕が遅延中') + upgrading, ['一時停止', pauseListening]);
    } else if (mtSkipped) {
      set('ok', (job ? `実行中 · 認識優先中 · ${job.label} ${job.done}/${job.total}` : '実行中 · 認識を優先中（一部翻訳を省略）') + upgrading, ['一時停止', pauseListening]);
    } else {
      set('ok', (job ? `実行中 · ${job.label} ${job.done}/${job.total}` : '実行中') + upgrading, ['一時停止', pauseListening]);
    }
  }
  else set('', '一時停止中', ['再開', () => { listener.userPaused = false; startListening(); }]);

  const parts: string[] = [];
  if (asr.state === 'ready') parts.push(`${asrModelLabel(asr.modelPath)} · ${asr.backend ?? ''}`);
  if (settings?.translateTo !== 'off' && mt.state === 'ready') parts.push(`Hy-MT3 翻訳 · ${mt.gpu ?? ''}`);
  right.textContent = parts.join('   ');
}
const pct = (d: DlState) => (d.total ? Math.floor((d.got / d.total) * 100) : 0);

// ---------------- live captions ----------------
const clock = (ms: number) => new Date(ms).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });

function renderLive() {
  const caps = $('#captions');
  const atBottom = caps.scrollHeight - caps.scrollTop - caps.clientHeight < 60;
  const last = partial ? -1 : captions.length - 1;
  const line = (c: Caption, cls: string) => h('div', { class: `cap${cls}` },
    h('span', { class: 't' }, clock(c.at)),
    h('div', {}, c.text ? h('div', { class: 'x' }, c.text) : h('div', { class: 'x dots' }, h('i'), h('i'), h('i')),
      c.tr ? h('div', { class: 'tr' }, c.tr) : null));
  caps.replaceChildren(...captions.map((c, i) => line(c, (c.pending ? ' settling' : '') + (i === last ? ' latest' : ''))));
  if (partial) caps.append(line({ at: partial.at, text: partial.text }, ' partial latest'));
  if (atBottom) caps.scrollTop = caps.scrollHeight;
  const hasContent = captions.length > 0 || !!partial;
  renderCapError(hasContent);
  renderCapNotice(hasContent);
  renderEmpty(hasContent);
}

function renderCapError(hasContent: boolean) {
  const box = $('#cap-err');
  if (!hasContent || !listener.error) { box.hidden = true; box.replaceChildren(); return; }
  box.hidden = false;
  box.replaceChildren(
    h('span', {}, `${srcName()}の音声を取得できません: ${listener.error}`),
    listener.needsPermission
      ? h('button', { class: 'btn', onclick: () => api.openScreenSettings() }, 'システム設定を開く')
      : h('button', { class: 'btn', onclick: () => { listener.userPaused = false; listener.retries = 0; startListening(); } }, '再試行'),
  );
}

async function switchToNano() {
  settings = await api.setSettings({ asrModel: 'nano' });
  asr = await api.asrStatus();
  livePerf.reset();
  renderSettingsStatus();
  renderStatus();
  renderLive();
  toast('軽量 nano モデルを取得しています（終わると自動で切り替わります）', 5000);
}

function renderCapNotice(hasContent: boolean) {
  const box = $('#cap-notice');
  const show = hasContent && listener.running && !listener.error && livePerf.shouldSuggestNano({
    asrModel: settings.asrModel,
    explicitModelPath: settings.modelPath,
    loadedModelPath: asr.modelPath,
    downloadingAsr: dls.asr.state === 'downloading',
    isCpuBackend: !asr.backend || /^cpu/i.test(asr.backend),
    translateEnabled: settings.translateTo !== 'off',
  });
  if (!show) { box.hidden = true; box.replaceChildren(); return; }
  // Avoid replacing children while already visible so clicks on the buttons are not dropped mid-render.
  if (!box.hidden && box.childElementCount > 0) return;
  box.hidden = false;
  box.replaceChildren(
    h('span', {}, '処理が追いつかず字幕が遅れています。軽量な Nano モデル（約4倍速い）に切り替えると改善します。'),
    h('button', { class: 'btn primary', onclick: () => void switchToNano() }, 'Nano に切り替え'),
    h('button', { class: 'btn', onclick: () => { livePerf.dismissNano(); renderLive(); } }, '閉じる'),
  );
}

function renderEmpty(hasContent: boolean) {
  const box = $('#empty');
  box.hidden = hasContent;
  if (hasContent) return;
  const icon = $('#empty-icon'), text = $('#empty-text'), extra = $('#empty-extra');
  extra.replaceChildren();
  const d = dls.asr;
  if (!asrReady() && d.state !== 'error') {
    icon.replaceChildren(svg(ICON.download));
    text.textContent = '初回セットアップ中：音声認識モデルをダウンロードしています';
    extra.append(
      h('div', { class: 'bigbar' }, h('i', { style: `width:${pct(d)}%` })),
      h('div', { class: 'num' }, d.total ? `${gb(d.got)} / ${gb(d.total)} GB · ${(d.bytesPerSec / 1e6).toFixed(1)} MB/s` : '接続しています…'),
      h('div', { class: 'sub' }, `初回だけ・約 ${settings?.asrModel === 'nano' ? '390MB' : '1.7GB'}。終わると自動で字幕が始まります。録音は今すぐでもできます（文字起こしは後で自動）。`));
  } else if (!asrReady()) {
    icon.replaceChildren(svg(ICON.warn));
    text.textContent = '音声認識モデルを取得できませんでした';
    extra.append(h('div', { class: 'sub' }, d.error ?? 'ネットワークを確認してください。'),
      h('button', { class: 'btn', onclick: () => api.dlStart('asr') }, '再試行'));
  } else if (listener.error) {
    icon.replaceChildren(svg(ICON.warn));
    text.textContent = `${srcName()}の音声を取得できません`;
    extra.append(h('div', { class: 'sub' }, listener.error),
      listener.needsPermission
        ? h('button', { class: 'btn', onclick: () => api.openScreenSettings() }, 'システム設定を開く')
        : h('button', { class: 'btn', onclick: () => { listener.userPaused = false; listener.retries = 0; startListening(); } }, '再試行'));
  } else if (!listener.running) {
    icon.replaceChildren(svg(ICON.caption));
    text.textContent = '一時停止中です。';
    extra.append(h('button', { class: 'btn', onclick: () => { listener.userPaused = false; startListening(); } }, '再開'));
  } else {
    icon.replaceChildren(svg(ICON.caption));
    text.textContent = `${srcName()}の音声を待っています。`;
    const shortcut = api.platform === 'darwin' ? '⌘⌥R' : 'Ctrl+Alt+R';
    const hint = settings.source === 'mic'
      ? `字幕は保存されません。残したいときは「録音開始」 · ${shortcut}`
      : `PC で再生中の音声（動画・会議など）を自動で文字起こしします。残したいときは「録音開始」 · ${shortcut}`;
    extra.append(h('div', { class: 'sub' }, hint));
  }
}

function tick() {
  $('#smeter i').style.width = `${Math.min(100, Math.sqrt(listener.cap?.level ?? 0) * 110)}%`;
  const now = Date.now();
  const lagging = livePerf.isLagging(listener.pending, now);
  const mtSkipped = settings.translateTo !== 'off' && livePerf.isMtSkippedRecently(now);
  if (rec || lagging !== lastLagState || mtSkipped !== lastMtSkipState) renderStatus();
  livePreview();
}

/** Re-transcribe the utterance in progress so words show up while they are being said.
 *  At most one request in flight; skipped when final captions are waiting or CPU is near saturation. */
function livePreview() {
  if (partialBusy || asr.state !== 'ready') return;
  if (!livePerf.allowPartial(listener.pending, Date.now())) return;
  const cur = listener.seg?.current();
  if (!cur || cur.speechSec < 0.4) return;
  if (partial && partial.id !== cur.id) { partial = null; partialLen = 0; }
  if (cur.pcm.length - partialLen < SR * 0.5) return;   // wait for ~0.5 s of new audio
  partialBusy = true;
  partialLen = cur.pcm.length;
  const at = Date.now() - (cur.pcm.length / SR) * 1000;
  api.transcribePartial(cur.pcm, settings.language)
    .then((text) => {
      // Ignore late results once that utterance has been finalized.
      if (text && listener.seg?.current()?.id === cur.id) { partial = { id: cur.id, at: partial?.at ?? at, text }; renderLive(); }
    })
    .catch(() => {})
    .finally(() => { partialBusy = false; });
}

function newSegmenter() {
  const base = listener.sample / SR;
  listener.seg = new Segmenter((s, e, pcm) => onSegment(base + s, base + e, pcm), true);
}

async function startListening(): Promise<boolean> {
  if (listener.running) return true;
  if (listener.starting) return false;
  listener.starting = true; listener.error = ''; listener.needsPermission = false;
  clearTimeout(listener.retryTimer);
  renderStatus();
  const src = settings.source;
  const usesSystem = src === 'system' || src === 'mix';
  try {
    if (usesSystem && api.platform === 'darwin') {
      const access = await api.screenAccess();
      if (access === 'denied' || access === 'restricted') {
        const permErr = new Error('macOS の「画面とシステムオーディオの収録」で Koetori を許可してください（許可した後はアプリの再起動が必要です）');
        permErr.name = 'NotAllowedError';
        throw permErr;
      }
    }
    const cap = new Capture(onPcm);
    cap.onEnded = () => onCaptureEnded(cap);
    await cap.start(src, settings.micDeviceId, api.platform, micProcessing());
    listener.cap = cap;
    listener.running = true;
    listener.retries = 0;
    newSegmenter();
    clearInterval(listener.timer);
    listener.timer = window.setInterval(tick, 100);
    return true;
  } catch (e) {
    const raw = e as Error;
    const info = classifyCaptureError(e, src === 'mic' ? 'mic' : 'system', api.platform);
    listener.needsPermission = info.needsPermission;
    listener.error = info.message;
    api.log(`capture start failed (${src}/${info.code}): ${raw.name}: ${raw.message}`);
    // Transient failures (device busy, OS hiccup) recover on their own; permission/config errors need the user.
    if (info.retryable && !listener.needsPermission && !listener.userPaused && listener.retries < 5) {
      listener.retries++;
      listener.retryTimer = window.setTimeout(() => { if (!listener.running && !listener.userPaused) startListening(); }, 3000 * listener.retries);
    }
    return false;
  } finally {
    listener.starting = false;
    renderStatus(); renderLive();
  }
}

/** The OS ended the stream mid-way (sleep, device change, sharing stopped): restart automatically. */
async function onCaptureEnded(cap: Capture) {
  if (listener.cap !== cap) return;
  api.log(`capture ended (${settings.source})`);
  await stopListening();
  if (!listener.userPaused) { listener.retries = 0; setTimeout(() => startListening(), 500); }
}

async function stopListening() {
  const cap = listener.cap;
  listener.cap = null; listener.running = false;
  partial = null; partialLen = 0;
  clearInterval(listener.timer);
  api.clearLiveMt().catch(() => {});
  await cap?.stop();
  listener.seg?.flush();
  listener.seg = null;
  renderStatus(); renderLive();
}

async function pauseListening() {
  if (rec) { toast('録音中は一時停止できません'); return; }
  listener.userPaused = true;
  await stopListening();
}

function onPcm(pcm: Float32Array) {
  listener.sample += pcm.length;
  if (rec) { api.append(rec.meta.id, toPcm16(pcm)); rec.samples += pcm.length; }
  listener.seg?.push(pcm);
}

function onSegment(start: number, end: number, pcm: Float32Array) {
  if (!asrReady()) return;
  const at = Date.now() - (listener.sample / SR - start) * 1000;
  const r = rec && rec.liveOk ? rec : null;
  const off = r ? r.startSample / SR : 0;
  const lang = settings.language;
  listener.pending++;
  if (r) r.pending++;
  // Keep the preview text on screen (dimmed) until the final transcript replaces it.
  const entry: Caption = { at: partial?.at ?? at, text: partial?.text ?? '', pending: true };
  partial = null; partialLen = 0;
  captions.push(entry);
  if (captions.length > 500) captions.splice(0, captions.length - 500);
  renderLive();
  const drop = () => { const i = captions.indexOf(entry); if (i >= 0) captions.splice(i, 1); };
  const recId = r ? r.meta.id : '';
  api.transcribeLiveSegment(recId, Math.max(0, start - off), Math.max(0, end - off), pcm, lang)
    .then((res) => {
      if (res.status === 'skipped') {
        const now = Date.now();
        livePerf.recordAsrSkipped(now);
        if (now - lastSkipLogAt > 10_000) { lastSkipLogAt = now; api.log('live asr skipped (backlog)'); }
        // Remove empty placeholders so stale dots never pile up; keep any preview text already shown.
        if (!entry.text) drop(); else entry.pending = false;
        return;
      }
      livePerf.recordAsrOk(res.audioSec, res.runMs, res.waitMs, Date.now());
      if (res.status === 'empty') { drop(); return; }
      const s = res.segment;
      entry.text = s.text; entry.pending = false;
      const target = settings.translateTo;
      if (target !== 'off' && target !== lang && mt.state !== 'no-model') {
        api.translateLive(recId, s.start, s.end, s.text, lang, target)
          .then((trRes) => {
            if (trRes.status === 'ok') {
              livePerf.recordMtOk(Date.now());
              if (settings.translateTo === target) entry.tr = trRes.tr;
            } else if (settings.translateTo === target) {
              livePerf.recordMtSkipped(Date.now());
            }
            renderStatus();
            if (view === 'live') renderLive();
          })
          .catch(() => {});
      }
    })
    .catch((e) => { drop(); if (r) r.failed = (e as Error).message; })
    .finally(() => { listener.pending--; if (r) r.pending--; renderStatus(); renderLive(); });
}

// ---------------- recording (optional layer on top of live captions) ----------------
async function toggleRecording() { return rec ? stopRecording() : startRecording(); }

async function startRecording() {
  const btn = $('#rec');
  btn.setAttribute('disabled', '');
  try {
    if (!listener.running) { listener.userPaused = false; if (!(await startListening())) { toast('音声を取得できないため録音できません', 5000); return; } }
    const meta = await api.begin(settings.source);
    // No flush here: the utterance in progress joins the recording instead of being cut in half.
    rec = { meta, startSample: listener.sample, samples: 0, pending: 0, failed: null, liveOk: asrReady() };
    btn.classList.add('on');
    btn.querySelector('.lbl')!.textContent = '録音停止';
    if (view !== 'live') showView('live');
  } catch (e) {
    toast('録音を開始できません: ' + ((e as Error).message || e), 6000);
  } finally { btn.removeAttribute('disabled'); renderStatus(); }
}

async function stopRecording() {
  const r = rec!;
  const btn = $('#rec');
  btn.setAttribute('disabled', '');
  try {
    listener.seg?.flush();          // the last utterance still belongs to the recording
    newSegmenter();
    rec = null;
    btn.classList.remove('on');
    btn.querySelector('.lbl')!.textContent = '録音開始';
    renderStatus();
    const id = r.meta.id;
    await api.end(id);
    if (r.liveOk) {
      await api.setStatus(id, 'transcribing');
      while (r.pending > 0) await new Promise((res) => setTimeout(res, 150));
      await api.setStatus(id, r.failed ? 'error' : 'done', r.failed ?? undefined);
      // Live captions are cut short for speed; redo the whole recording with longer segments.
      if (!r.failed) void refineRecording(id);
    } else if (asrReady()) {
      transcribeRecording(id);
    }
    await refreshList();
    toast('録音を保存しました（右上の ☰ で履歴）');
  } finally { btn.removeAttribute('disabled'); renderStatus(); }
}

// ---------------- offline transcription ----------------
let offlineChain: Promise<void> = Promise.resolve();
function transcribeRecording(id: string): Promise<void> {
  if (jobs.has(id)) return Promise.resolve();
  jobs.set(id, { done: 0, total: 0, label: '文字起こし中' });
  renderStatus();
  const run = offlineChain.then(async () => {
    try {
      const lang = settings.language;
      await api.clearSegments(id, lang);
      await refreshDetail(id);
      const pcm = await decodeToMono16k(await api.readAudio(id));
      await api.setDuration(id, pcm.length / SR);
      const segs = segmentAll(pcm);
      const job = jobs.get(id)!;
      job.total = segs.length;
      for (const s of segs) {
        await api.transcribeSegment(id, s.start, s.end, s.pcm, lang);
        job.done++;
        renderStatus();
        await refreshDetail(id);
      }
      await api.setStatus(id, 'done');
    } catch (e) {
      await api.setStatus(id, 'error', (e as Error).message);
      toast('文字起こしに失敗しました: ' + (e as Error).message, 6000);
    } finally {
      jobs.delete(id);
      await refreshDetail(id);
      await refreshList();
      renderStatus();
    }
  });
  offlineChain = run.catch(() => {});
  return run;
}

/**
 * Second pass over a finished live recording, with the long offline segments (more context per clip).
 * The live transcript stays visible and in place until the refined one is complete, and is kept as-is
 * if the pass fails, finds nothing, or the user edited the text in the meantime.
 */
function refineRecording(id: string): Promise<void> {
  if (jobs.has(id)) return Promise.resolve();
  jobs.set(id, { done: 0, total: 0, label: '精度を上げています' });
  renderStatus();
  const run = offlineChain.then(async () => {
    try {
      const before = (await api.get(id)).segments.map((s) => s.text);
      const lang = settings.language;
      const pcm = await decodeToMono16k(await api.readAudio(id));
      const segs = segmentAll(pcm);
      const job = jobs.get(id)!;
      job.total = segs.length;
      const out: Segment[] = [];
      for (const s of segs) {
        const seg = await api.transcribeSegment('', s.start, s.end, s.pcm, lang);  // '' = do not store yet
        if (seg) out.push(seg);
        job.done++;
        renderStatus();
        renderList();
      }
      if (!out.length) return;
      const { replaced } = await api.replaceSegments(id, before, out);
      if (!replaced) api.log(`refine skipped (${id}): transcript was edited during the pass`);
    } catch (e) {
      api.log(`refine failed (${id}): ${(e as Error).message}`);
    } finally {
      jobs.delete(id);
      await refreshDetail(id).catch(() => {});
      await refreshList().catch(() => {});
      renderStatus();
    }
  });
  offlineChain = run.catch(() => {});
  return run;
}

async function refreshDetail(id: string) {
  if (view === 'library' && selectedId === id) { current = await api.get(id); renderDetail(); }
  renderList();
}

/** Recordings made before the model existed get processed as soon as it does. */
function processPending() {
  if (!asrReady()) return;
  for (const r of recordings) if ((r.status === 'pending' || r.status === 'transcribing') && !jobs.has(r.id) && r.id !== rec?.meta.id) transcribeRecording(r.id);
}

// ---------------- library ----------------
function showView(v: 'live' | 'library') {
  view = v;
  $('#live').hidden = v !== 'live';
  $('#library').hidden = v !== 'library';
  $('#lib').classList.toggle('on', v === 'library');
  if (v === 'library') { refreshList(); if (!selectedId && recordings[0]) select(recordings[0].id); else if (selectedId) select(selectedId); }
}
async function openLibrary(id?: string) {
  if (id) selectedId = id;
  showView('library');
}

async function refreshList() {
  recordings = await api.list();
  renderList();
}

function renderList() {
  const q = ($('#search') as HTMLInputElement).value.trim().toLowerCase();
  const ul = $('#list');
  ul.replaceChildren();
  for (const r of recordings) {
    const body = r.segments.map((s) => s.text).join(' ');
    if (q && !r.title.toLowerCase().includes(q) && !body.toLowerCase().includes(q)) continue;
    let preview = body.slice(0, 80);
    if (q) { const i = body.toLowerCase().indexOf(q); if (i > 20) preview = '…' + body.slice(i - 20, i + 60); }
    const st = jobs.get(r.id);
    const label = st ? `${st.label} ${Math.round((st.done / Math.max(1, st.total)) * 100)}%` : STATUS_LABEL[r.status];
    ul.append(h('li', { class: r.id === selectedId ? 'sel' : '', onclick: () => select(r.id) },
      h('div', { class: 't' }, r.title),
      h('div', { class: 'm' }, h('span', {}, fmtDate(r.createdAt)), h('span', {}, fmtTime(r.durationSec)),
        label ? h('span', { class: `badge ${r.status}` }, label) : null),
      preview ? h('div', { class: 'p' }, preview) : null));
  }
  if (!ul.children.length) ul.append(h('li', { class: 'muted' }, recordings.length ? '該当なし' : 'まだ録音がありません'));
}

async function select(id: string) {
  selectedId = id;
  renderList();
  if (rec && rec.meta.id === id) { showView('live'); return; }
  current = await api.get(id);
  if (audioUrl) URL.revokeObjectURL(audioUrl);
  audioUrl = null;
  try {
    const bytes = await api.readAudio(id);
    audioUrl = URL.createObjectURL(new Blob([bytes as BlobPart], { type: mimeFor(current.audioFile) }));
  } catch { /* missing audio */ }
  renderDetail();
}

function renderDetail() {
  const d = $('#detail');
  if (!current) { d.replaceChildren(h('div', { class: 'lib-empty' }, '録音を選んでください')); return; }
  const m = current;
  const title = h('input', { class: 'dtitle', value: m.title }) as HTMLInputElement;
  title.addEventListener('change', async () => { current = await api.rename(m.id, title.value); refreshList(); });
  title.addEventListener('keydown', (e) => { if (e.key === 'Enter') title.blur(); });

  const busy = m.status === 'transcribing' || jobs.has(m.id);
  const canTr = settings.translateTo !== 'off' && mt.state !== 'no-model';
  const actions = h('div', { class: 'row wrap' },
    h('button', { class: 'btn primary', disabled: busy || !asrReady(), onclick: () => transcribeRecording(m.id) }, m.segments.length ? '再文字起こし' : '文字起こし'),
    canTr ? h('button', { class: 'btn', disabled: busy || !m.segments.length, onclick: () => translateRecording(m.id) }, '翻訳') : null,
    h('button', { class: 'btn', disabled: !m.segments.length, onclick: async () => { await navigator.clipboard.writeText(await api.text(m.id, 'txt')); toast('コピーしました'); } }, 'コピー'),
    menu('書き出し', [
      ['テキスト (.txt)', () => doExport('txt')],
      ['テキスト・時刻/翻訳付き (.txt)', () => doExport('txt-ts')],
      ['Markdown (.md)', () => doExport('md')],
      ['字幕 (.srt)', () => doExport('srt')],
      ['音声ファイル', async () => { if (await api.exportAudio(m.id)) toast('保存しました'); }],
    ]),
    h('button', { class: 'btn', onclick: () => api.reveal(m.id) }, 'フォルダ'),
    h('button', { class: 'btn danger', disabled: busy, onclick: () => remove(m) }, '削除'),
  );
  const audio = audioUrl ? h('audio', { controls: true, src: audioUrl, preload: 'metadata' }) as HTMLAudioElement : null;

  const banners: HTMLElement[] = [];
  const job = jobs.get(m.id);
  if (job) banners.push(h('div', { class: 'banner' }, `${job.label}… ${job.done}/${job.total}`, h('div', { class: 'bar2' }, h('i', { style: `width:${Math.round((job.done / Math.max(1, job.total)) * 100)}%` }))));
  else if (m.status === 'error') banners.push(h('div', { class: 'banner err' }, `エラー: ${m.error || '不明'}`));
  else if (m.status === 'pending' && !asrReady()) banners.push(h('div', { class: 'banner' }, 'モデルの準備ができたら自動で文字起こしします。'));
  else if (m.status === 'done' && !m.segments.length) banners.push(h('div', { class: 'banner' }, '音声が検出されませんでした。'));

  const tr = h('div', { class: 'transcript' });
  m.segments.forEach((s, i) => {
    const tx = h('div', { class: 'tx', contentEditable: 'true', spellcheck: false }, s.text);
    tx.addEventListener('blur', async () => {
      const v = tx.textContent ?? '';
      if (v !== s.text) { s.text = v; current = await api.updateSegment(m.id, i, v); refreshList(); }
    });
    tr.append(h('div', { class: 'line' },
      h('span', { class: 'ts', title: 'ここから再生', onclick: () => { if (audio) { audio.currentTime = s.start; audio.play(); } } }, fmtTime(s.start)),
      h('div', {}, tx, s.tr ? h('div', { class: 'trl' }, s.tr) : null)));
  });

  d.replaceChildren(
    h('div', { class: 'dhead' }, title,
      h('div', { class: 'dmeta' }, h('span', {}, new Date(m.createdAt).toLocaleString('ja-JP')), h('span', {}, fmtTime(m.durationSec)),
        h('span', {}, SOURCE_LABEL[m.source]), h('span', {}, `言語: ${m.language}`)),
      actions, audio),
    ...banners, tr);

  if (audio) {
    const lines = [...tr.querySelectorAll<HTMLElement>('.line')];
    audio.addEventListener('timeupdate', () => {
      const t = audio.currentTime;
      let active: HTMLElement | null = null;
      for (let i = 0; i < m.segments.length; i++) if (m.segments[i].start <= t + 0.05 && t < (m.segments[i + 1]?.start ?? Infinity)) active = lines[i];
      for (const l of lines) l.classList.toggle('now', l === active);
      if (active && !audio.paused && document.activeElement?.closest('.line') !== active) active.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });
  }
}

async function translateRecording(id: string) {
  jobs.set(id, { done: 0, total: current?.segments.length ?? 0, label: '翻訳中' });
  renderStatus(); renderDetail();
  try { await api.translateRecording(id); } catch (e) { toast('翻訳に失敗しました: ' + (e as Error).message, 6000); }
  jobs.delete(id);
  await refreshDetail(id);
  renderStatus();
}

function menu(label: string, items: [string, () => void][]) {
  const box = h('div', { class: 'menu' });
  const list = h('div', { class: 'items', hidden: true });
  for (const [t, fn] of items) list.append(h('button', { onclick: () => { list.hidden = true; fn(); } }, t));
  box.append(h('button', { class: 'btn', onclick: (e: Event) => { e.stopPropagation(); list.hidden = !list.hidden; } }, label + ' ▾'), list);
  document.addEventListener('click', () => (list.hidden = true));
  return box;
}

async function doExport(fmt: 'txt' | 'txt-ts' | 'md' | 'srt') {
  if (await api.exportText(current!.id, fmt)) toast('保存しました');
}

async function remove(m: RecordingMeta) {
  if (!confirm(`「${m.title}」を削除しますか？\n（ごみ箱に移動します）`)) return;
  await api.remove(m.id);
  selectedId = null; current = null;
  await refreshList();
  renderDetail();
}

// ---------------- import ----------------
async function afterImport(metas: RecordingMeta[]) {
  if (!metas.length) return;
  await refreshList();
  await openLibrary(metas[0].id);
  if (asrReady()) for (const m of metas) transcribeRecording(m.id);
}

// ---------------- settings ----------------
function renderSettingsStatus() {
  const ms = document.getElementById('m-status');
  if (ms) {
    const d = dls.asr;
    ms.textContent = asr.state === 'no-model'
      ? (d.state === 'downloading' ? `ダウンロード中 ${pct(d)}%（${gb(d.got)} / ${gb(d.total)} GB）` : 'モデルがありません')
      : `${asr.modelPath}\n状態: ${asr.state}${asr.device ? ` / ${asr.device}` : ''}${asr.error ? `\n${asr.error}` : ''}`
        + (d.state === 'downloading' ? `\n${settings.asrModel === 'nano' ? '軽量 nano' : '標準'}モデルをダウンロード中 ${pct(d)}%（終わると自動で切り替え、使わないモデルは削除）` : '');
  }
  const ts = document.getElementById('t-status');
  if (ts) {
    const d = dls.mt;
    ts.textContent = mt.state === 'off' ? 'オフ（上部の「翻訳」で言語を選ぶと有効になります）'
      : d.state === 'downloading' ? `ダウンロード中 ${pct(d)}%`
      : mt.state === 'no-model' ? 'モデルがありません'
      : `${mt.modelPath}\n状態: ${mt.state}${mt.gpu ? ` / ${mt.gpu}` : ''}${mt.error ? `\n${mt.error}` : ''}\nライセンス: Apache-2.0（Tencent Hy-MT3）`;
  }
}

async function refreshMicList(selectedId = settings.micDeviceId) {
  const micSel = $('#s-mic') as HTMLSelectElement;
  micSel.replaceChildren(h('option', { value: '' }, '既定のマイク'));
  try { for (const d of await listMics()) if (d.deviceId !== 'default') micSel.append(h('option', { value: d.deviceId }, d.label || 'マイク')); } catch { /* */ }
  micSel.value = selectedId;
}

const inputTest = {
  cap: null as Capture | null,
  runId: 0,
  running: false,
  starting: false,
  source: 'system' as CaptureSource,
  buf: new TestAudioBuffer(),
  timer: 0,
  startedAt: 0,
  heardSpeech: false,
  pausedListener: false,
  audioUrl: null as string | null,
  dotClass: '',
  message: 'テストしたい音声ソースを選んで「テスト開始」を押してください。',
};

function clearInputTestAudio() {
  const audio = $('#t-audio') as HTMLAudioElement;
  audio.pause();
  audio.removeAttribute('src');
  audio.hidden = true;
  if (inputTest.audioUrl) {
    URL.revokeObjectURL(inputTest.audioUrl);
    inputTest.audioUrl = null;
  }
}

function renderInputTest() {
  const btn = $('#t-toggle') as HTMLButtonElement;
  const applyBtn = $('#t-apply') as HTMLButtonElement;
  const srcSel = $('#t-source') as HTMLSelectElement;
  srcSel.value = inputTest.source;
  btn.disabled = inputTest.starting;
  btn.textContent = inputTest.running ? 'テスト停止' : inputTest.starting ? '開始中…' : 'テスト開始';
  btn.classList.toggle('primary', !inputTest.running);
  applyBtn.hidden = inputTest.source === settings.source;
  $('#t-dot').className = `sdot ${inputTest.dotClass}`;
  $('#t-msg').textContent = inputTest.message;
  if (!inputTest.running) {
    $('#t-meter i').style.width = '0%';
    $('#t-peak').textContent = '0%';
  }
}

function tickInputTest() {
  if (!inputTest.running || !inputTest.cap) return;
  const lvl = Math.min(100, Math.round(Math.sqrt(inputTest.cap.level) * 110));
  $('#t-meter i').style.width = `${lvl}%`;
  $('#t-peak').textContent = `${lvl}%`;
  if (inputTest.cap.level > 0.008) inputTest.heardSpeech = true;
  if (inputTest.heardSpeech) {
    inputTest.dotClass = 'ok';
    inputTest.message = '音声を検出しています（テスト停止で再生確認できます）';
  } else if (Date.now() - inputTest.startedAt > 3000) {
    inputTest.dotClass = 'warn';
    inputTest.message = inputTest.source === 'mic'
      ? '音声が検出されません。マイクのミュートやデバイス選択を確認してください。'
      : inputTest.source === 'mix'
        ? '音声が検出されません。マイクまたは PC の再生状態を確認してください。'
        : '音声が検出されません。PC で音声を再生し、既定の再生デバイスになっているか確認してください。';
  } else {
    inputTest.dotClass = 'warn';
    inputTest.message = '入力を確認しています… 声を出すか PC で音声を再生してください。';
  }
  $('#t-dot').className = `sdot ${inputTest.dotClass}`;
  $('#t-msg').textContent = inputTest.message;
}

async function startInputTest() {
  if (inputTest.running || inputTest.starting) return;
  if (rec) {
    inputTest.dotClass = 'warn';
    inputTest.message = '録音中は入力テストを開始できません（録音停止後に実行してください）。';
    renderInputTest();
    return;
  }
  const runId = ++inputTest.runId;
  inputTest.starting = true;
  inputTest.heardSpeech = false;
  inputTest.buf.clear();
  clearInputTestAudio();
  inputTest.dotClass = 'warn';
  inputTest.message = '入力テストを開始しています…';
  renderInputTest();

  const src = inputTest.source;
  const usesSystem = src === 'system' || src === 'mix';
  try {
    if (listener.running) {
      inputTest.pausedListener = true;
      await stopListening();
    }
    if (usesSystem && api.platform === 'darwin') {
      const access = await api.screenAccess();
      if (access === 'denied' || access === 'restricted') {
        const permErr = new Error('macOS の「画面とシステムオーディオの収録」で Koetori を許可してください（許可した後はアプリの再起動が必要です）');
        permErr.name = 'NotAllowedError';
        throw permErr;
      }
    }
    const cap = new Capture((pcm) => { inputTest.buf.push(pcm); });
    cap.onEnded = () => {
      if (inputTest.cap === cap) void stopInputTest({ overrideMsg: '音声入力が途中で終了しました。', overrideDot: 'err' });
    };
    await cap.start(src, settings.micDeviceId, api.platform, micProcessing());
    if (inputTest.runId !== runId) {
      await cap.stop();
      return;
    }
    inputTest.cap = cap;
    inputTest.running = true;
    inputTest.startedAt = Date.now();
    if (src === 'mic' || src === 'mix') void refreshMicList();
    clearInterval(inputTest.timer);
    inputTest.timer = window.setInterval(tickInputTest, 80);
    tickInputTest();
  } catch (e) {
    if (inputTest.runId === runId) {
      const info = classifyCaptureError(e, src === 'mic' ? 'mic' : 'system', api.platform);
      inputTest.dotClass = 'err';
      inputTest.message = info.message;
    }
    if (inputTest.pausedListener) {
      inputTest.pausedListener = false;
      if (!listener.userPaused && asrReady()) void startListening();
    }
  } finally {
    if (inputTest.runId === runId) inputTest.starting = false;
    renderInputTest();
  }
}

async function stopInputTest(opts: { overrideMsg?: string; overrideDot?: string; keepPaused?: boolean } = {}) {
  inputTest.runId++;
  inputTest.starting = false;
  clearInterval(inputTest.timer);
  const cap = inputTest.cap;
  inputTest.cap = null;
  inputTest.running = false;
  await cap?.stop();

  if (inputTest.buf.length > 0) {
    clearInputTestAudio();
    const wav = encodeWav(inputTest.buf.toFloat32Array());
    inputTest.audioUrl = URL.createObjectURL(new Blob([wav as BlobPart], { type: 'audio/wav' }));
    const audio = $('#t-audio') as HTMLAudioElement;
    audio.src = inputTest.audioUrl;
    audio.hidden = false;
  }

  if (opts.overrideMsg) {
    inputTest.dotClass = opts.overrideDot ?? 'warn';
    inputTest.message = opts.overrideMsg;
  } else if (inputTest.buf.length > 0) {
    inputTest.dotClass = inputTest.heardSpeech ? 'ok' : 'warn';
    inputTest.message = inputTest.heardSpeech
      ? 'テスト完了：音声を検出しました（下のプレイヤーで再生確認できます）。'
      : 'テスト完了：有効な音声は検出されませんでした（再生またはデバイス設定を確認してください）。';
  } else {
    inputTest.dotClass = '';
    inputTest.message = 'テストを停止しました。';
  }
  renderInputTest();

  if (inputTest.pausedListener && !opts.keepPaused) {
    inputTest.pausedListener = false;
    if (!listener.userPaused && asrReady()) void startListening();
  }
}

async function openSettings() {
  ($('#s-backend') as HTMLSelectElement).value = settings.backend;
  ($('#s-asr-model') as HTMLSelectElement).value = settings.asrModel;
  ($('#s-threads') as HTMLInputElement).value = String(settings.threads);
  await refreshMicList();
  ($('#s-mic-ns') as HTMLInputElement).checked = settings.micNoiseSuppression;
  ($('#s-mic-agc') as HTMLInputElement).checked = settings.micAutoGain;
  $('#s-audio-note').textContent = api.platform === 'darwin'
    ? 'macOS で「PC音声」「両方」を使うには「画面とシステムオーディオの収録」の許可が必要です（macOS 13 以降）。'
    : '「PC音声」は Windows の既定の再生デバイスから直接取り込みます（仮想オーディオケーブル不要）。';
  inputTest.source = settings.source;
  inputTest.dotClass = '';
  inputTest.message = 'テストしたい音声ソースを選んで「テスト開始」を押してください。';
  clearInputTestAudio();
  renderInputTest();
  renderSettingsStatus();
  ($('#settings') as HTMLDialogElement).showModal();
  api.asrDevices().then((d) => ($('#devices').textContent = d.join('\n')));
}

function bindSettings() {
  const save = async (p: Partial<Settings>) => { settings = await api.setSettings(p); asr = await api.asrStatus(); renderSettingsStatus(); renderStatus(); };
  $('#s-asr-model').addEventListener('change', async (e) => {
    await save({ asrModel: (e.target as HTMLSelectElement).value as Settings['asrModel'] });
    livePerf.reset();
    renderLive();
  });
  $('#s-backend').addEventListener('change', (e) => save({ backend: (e.target as HTMLSelectElement).value as Settings['backend'] }));
  $('#s-threads').addEventListener('change', (e) => save({ threads: Math.max(0, parseInt((e.target as HTMLInputElement).value) || 0) }));
  // A mic setting only takes effect when capture restarts: restart whichever mic capture is running.
  const saveMic = async (p: Partial<Settings>) => {
    await save(p);
    if (inputTest.running && (inputTest.source === 'mic' || inputTest.source === 'mix')) {
      await stopInputTest({ keepPaused: true });
      await startInputTest();
    } else if ((settings.source === 'mic' || settings.source === 'mix') && listener.running) {
      await stopListening();
      await startListening();
    }
  };
  $('#s-mic').addEventListener('change', (e) => saveMic({ micDeviceId: (e.target as HTMLSelectElement).value }));
  $('#s-mic-ns').addEventListener('change', (e) => saveMic({ micNoiseSuppression: (e.target as HTMLInputElement).checked }));
  $('#s-mic-agc').addEventListener('change', (e) => saveMic({ micAutoGain: (e.target as HTMLInputElement).checked }));
  $('#t-source').addEventListener('change', async (e) => {
    inputTest.source = (e.target as HTMLSelectElement).value as CaptureSource;
    renderInputTest();
    if (inputTest.running) {
      await stopInputTest({ keepPaused: true });
      await startInputTest();
    }
  });
  $('#t-toggle').addEventListener('click', () => (inputTest.running ? stopInputTest() : startInputTest()));
  $('#t-apply').addEventListener('click', async () => {
    if (inputTest.running || inputTest.pausedListener) {
      settings = await api.setSettings({ source: inputTest.source });
      renderBar();
      renderInputTest();
    } else {
      await setSource(inputTest.source);
      renderInputTest();
    }
    toast('音声ソースを切り替えました');
  });
  $('#t-audio').addEventListener('play', () => { if (inputTest.running) void stopInputTest(); });
  $('#settings').addEventListener('close', () => {
    clearInputTestAudio();
    if (inputTest.running || inputTest.starting || inputTest.pausedListener) void stopInputTest();
  });
  $('#m-pick').addEventListener('click', async () => { if (await api.pickModel()) { settings = await api.getSettings(); asr = await api.asrStatus(); renderSettingsStatus(); renderStatus(); } });
  $('#m-dir').addEventListener('click', () => api.openModelsDir());
  $('#m-dl').addEventListener('click', () => api.dlStart('asr'));
}

// ---------------- top bar ----------------
function renderBar() {
  $('#src-sys').classList.toggle('on', settings.source === 'system');
  $('#src-mic').classList.toggle('on', settings.source === 'mic');
  $('#src-mix').classList.toggle('on', settings.source === 'mix');
  ($('#lang') as HTMLSelectElement).value = settings.language;
  ($('#tr') as HTMLSelectElement).value = settings.translateTo;
  $('#tr').parentElement!.classList.toggle('active', settings.translateTo !== 'off');
}

/** Switch live audio source (system output / mic / mic + system). Restarts capture while keeping any active recording open. */
async function setSource(src: CaptureSource) {
  if (settings.source === src) return;
  settings = await api.setSettings({ source: src });
  renderBar();
  if (listener.running || rec || (!listener.userPaused && asrReady())) {
    await stopListening();
    listener.retries = 0;
    await startListening();
  } else {
    renderLive();
  }
}

const optionLabel = (sel: string, value: string) =>
  ((($(sel) as HTMLSelectElement).querySelector(`option[value="${value}"]`)?.textContent) ?? value).replace(/^→\s*/, '');

async function setTranslate(to: string) {
  const prev = settings.translateTo;
  // Translating into the language being spoken does nothing: move the spoken language instead.
  const lang = languageAfterTargetChange(settings.language, prev, to);
  if (lang) settings = await api.setSettings({ language: lang });
  settings = await api.mtSetTarget(to);
  mt = await api.mtStatus();
  renderBar(); renderStatus();
  if (lang) toast(`話す言語を ${optionLabel('#lang', lang)} に切り替えました`);
  else if (to !== 'off') toast(mt.state === 'no-model' ? '翻訳モデルを取得しています（約 1.3GB・初回だけ）' : '翻訳をオンにしました');
}

async function setLanguage(lang: string) {
  const prev = settings.language;
  settings = await api.setSettings({ language: lang });
  const to = targetAfterLanguageChange(prev, lang, settings.translateTo);
  if (to) {
    settings = await api.mtSetTarget(to);
    mt = await api.mtStatus();
    toast(`翻訳先を ${optionLabel('#tr', to)} に切り替えました`);
  }
  renderBar(); renderStatus();
}

// ---------------- boot ----------------
async function boot() {
  document.body.classList.add(api.platform === 'darwin' ? 'mac' : 'win');
  settings = await api.getSettings();
  [asr, mt, dls.asr, dls.mt] = await Promise.all([api.asrStatus(), api.mtStatus(), api.dlState('asr'), api.dlState('mt')]);
  renderBar(); renderStatus(); renderLive();

  $('#src-sys').addEventListener('click', () => setSource('system'));
  $('#src-mic').addEventListener('click', () => setSource('mic'));
  $('#src-mix').addEventListener('click', () => setSource('mix'));
  $('#lang').addEventListener('change', (e) => setLanguage((e.target as HTMLSelectElement).value));
  $('#tr').addEventListener('change', (e) => setTranslate((e.target as HTMLSelectElement).value));
  $('#rec').addEventListener('click', toggleRecording);
  $('#lib').addEventListener('click', () => showView(view === 'library' ? 'live' : 'library'));
  $('#pin').addEventListener('click', async () => $('#pin').classList.toggle('on', await api.pin()));
  const pop = $('#more-pop');
  $('#more').addEventListener('click', (e) => { e.stopPropagation(); pop.hidden = !pop.hidden; });
  document.addEventListener('click', () => (pop.hidden = true));
  pop.addEventListener('click', async (e) => {
    const act = (e.target as HTMLElement).dataset.act;
    if (act === 'import') afterImport(await api.importDialog());
    if (act === 'library') showView('library');
    if (act === 'settings') openSettings();
    if (act === 'models') api.openModelsDir();
    if (act === 'clear') { captions = []; partial = null; api.clearLiveMt().catch(() => {}); renderLive(); }
  });
  $('#search').addEventListener('input', renderList);
  bindSettings();

  api.onHotkey(() => toggleRecording());
  api.onAsrStatus((s) => {
    const was = asr.state; const prevPath = asr.modelPath; asr = s;
    if (prevPath !== s.modelPath) livePerf.reset();
    renderStatus(); if (view === 'live') renderLive(); renderSettingsStatus();
    if (was === 'no-model' && s.state !== 'no-model') { refreshList().then(processPending); if (current) renderDetail(); if (!listener.userPaused) startListening(); }
  });
  api.onMtStatus((s) => { mt = s; renderStatus(); renderSettingsStatus(); });
  api.onDownloadProgress((d) => {
    dls[d.kind] = d;
    renderStatus(); renderSettingsStatus();
    if (d.kind === 'asr' && view === 'live') renderLive();
  });
  api.onTranslateProgress((id, done, total) => { const j = jobs.get(id); if (j) { j.done = done; j.total = total; renderStatus(); } });

  // drag & drop import
  let depth = 0;
  window.addEventListener('dragenter', (e) => { e.preventDefault(); depth++; $('#drop').hidden = false; });
  window.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; $('#drop').hidden = true; } });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', async (e) => {
    e.preventDefault(); depth = 0; $('#drop').hidden = true;
    const files = [...(e.dataTransfer?.files ?? [])];
    if (files.length) afterImport(await api.importFiles(files));
  });
  window.addEventListener('beforeunload', (e) => { if (rec) { e.preventDefault(); e.returnValue = ''; } });

  await refreshList();
  processPending();
  if (asrReady()) { api.asrLoad().catch(() => {}); startListening(); }   // live captions start right away
}

boot();
