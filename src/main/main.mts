import { app, BrowserWindow, ipcMain, dialog, shell, session, desktopCapturer, globalShortcut, Menu, systemPreferences } from 'electron';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as store from './store.mjs';
import * as asr from './asr.mjs';
import * as mt from './translate.mjs';
import * as dl from './download.mjs';
import { compute } from './scheduler.mjs';
import { needsAsrDownload } from './models.mjs';
import { isAllowedPermissionCheck, isAllowedPermissionRequest, resolveDisplayMediaRequest } from './media-permissions.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
let win: BrowserWindow | null = null;

if (!app.requestSingleInstanceLock()) app.quit();
// Speaker-output capture: Windows uses WASAPI loopback natively. On macOS 13+ Chromium can do the same
// through ScreenCaptureKit when this feature is on (the user grants "Screen & System Audio Recording").
if (process.platform === 'darwin') app.commandLine.appendSwitch('enable-features', 'MacLoopbackAudioForScreenShare,MacSckSystemAudioLoopbackOverride');
app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

function send(channel: string, ...args: unknown[]) {
  // Status updates can arrive after the window is gone (e.g. asr.unload() on quit).
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
  win.webContents.send(channel, ...args);
}
function logLine(line: string) {
  fsp.appendFile(path.join(app.getPath('userData'), 'koetori.log'), `${new Date().toISOString()} ${String(line).slice(0, 500)}\n`).catch(() => {});
}

function createWindow() {
  const mac = process.platform === 'darwin';
  win = new BrowserWindow({
    width: 980, height: 640, minWidth: 720, minHeight: 420,
    title: 'Koetori', backgroundColor: '#1c1d24', show: false,
    titleBarStyle: 'hidden',
    ...(mac ? { trafficLightPosition: { x: 18, y: 22 } } : { titleBarOverlay: { color: '#00000000', symbolColor: '#c9cbd6', height: 44 } }),
    webPreferences: {
      preload: path.join(here, 'preload.cjs'),
      contextIsolation: true, sandbox: true, nodeIntegration: false,
    },
  });
  win.loadFile(path.join(here, '..', 'renderer', 'index.html'));
  win.once('ready-to-show', () => win?.show());
  win.webContents.setWindowOpenHandler(({ url }) => { if (url.startsWith('https://')) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.on('closed', () => { win = null; });
}

app.whenReady().then(async () => {
  Menu.setApplicationMenu(process.platform === 'darwin' ? Menu.buildFromTemplate([
    { role: 'appMenu' }, { role: 'editMenu' }, { role: 'viewMenu' }, { role: 'windowMenu' },
  ]) : null);

  const ses = session.defaultSession;
  ses.setPermissionCheckHandler((_wc, perm) => isAllowedPermissionCheck(perm));
  ses.setPermissionRequestHandler((_wc, perm, cb) => cb(isAllowedPermissionRequest(perm)));
  // System audio ("loopback") capture for getDisplayMedia. On Windows this captures WASAPI loopback
  // without starting screen video capture when the renderer requests { audio: true, video: false }.
  ses.setDisplayMediaRequestHandler(async (req, cb) => {
    try {
      const streams = await resolveDisplayMediaRequest(
        req,
        () => desktopCapturer.getSources({ types: ['screen'] }),
        process.platform,
      );
      cb(streams);
    } catch (e) {
      logLine(`displayMedia handler error: ${(e as Error).message}`);
      try { cb({}); } catch { /* callback already settled */ }
    }
  });

  compute.setShouldShareCpu(() => asr.isOnCpu() && mt.isOnCpu());
  asr.setStatusListener((s) => send('asr:status', s));
  mt.setStatusListener((s) => send('mt:status', s));
  dl.onProgress((s) => send('dl:progress', s));
  await store.repairInterrupted().catch(() => {});
  createWindow();
  ensureModels();

  globalShortcut.register('CommandOrControl+Alt+R', () => send('hotkey:toggle'));
});

app.on('will-quit', () => { globalShortcut.unregisterAll(); asr.unload(); mt.unload(); });
app.on('window-all-closed', () => app.quit());

// ---------- settings / model ----------

ipcMain.handle('settings:get', () => store.loadSettings());
ipcMain.handle('settings:set', async (_e, patch: Partial<store.Settings>) => {
  const before = store.loadSettings();
  const after = store.saveSettings(patch);
  if (before.modelPath !== after.modelPath || before.backend !== after.backend || before.threads !== after.threads) asr.unload();
  if (before.threads !== after.threads) mt.unload();
  if (before.asrModel !== after.asrModel) await switchAsrModel();
  return after;
});

/** Standard ⇄ nano: drop a download of the other size, use the wanted one if present, else fetch it. */
async function switchAsrModel() {
  await dl.stop('asr');
  // getStatus() reports 'ready' only while the model to use now is the loaded one.
  if (asr.getStatus().state !== 'ready') {
    // Swap between jobs; a running transcription finishes on the model it started with.
    // Deleting the other size may fail while it is still loaded (Windows locks it), so retry once unloaded.
    asr.unloadWhenIdle()
      .then(() => { send('asr:status', asr.getStatus()); asr.ensureLoaded().catch(() => {}); return store.pruneStaleAsrModels(); })
      .then((removed) => { if (removed.length) logLine(`removed unused model: ${removed.join(', ')}`); })
      .catch(() => {});
  }
  ensureModels();
}

ipcMain.handle('asr:status', () => asr.getStatus());
ipcMain.handle('asr:load', async () => { await asr.ensureLoaded(); return asr.getStatus(); });
ipcMain.handle('asr:devices', () => asr.listDevices());
ipcMain.handle('asr:pickModel', async () => {
  const r = await dialog.showOpenDialog(win!, { title: 'モデルファイルを選択', filters: [{ name: 'GGUF model', extensions: ['gguf'] }], properties: ['openFile'] });
  if (r.canceled || !r.filePaths[0]) return null;
  store.saveSettings({ modelPath: r.filePaths[0] });
  asr.unload();
  return r.filePaths[0];
});
ipcMain.handle('asr:openModelsDir', async () => {
  await fsp.mkdir(store.modelsDir(), { recursive: true });
  await shell.openPath(store.modelsDir());
});

/** A newly downloaded ASR model takes over: swap it in between jobs, then delete the ones no longer needed. */
async function onAsrModelDownloaded() {
  await asr.unloadWhenIdle();
  const removed = await store.pruneStaleAsrModels();
  if (removed.length) logLine(`removed unused model: ${removed.join(', ')}`);
  send('asr:status', asr.getStatus());
  asr.ensureLoaded().catch(() => {});
}

/** Setup without any clicks: fetch whatever model is missing, of the wanted size, and move off an obsolete one. */
function ensureModels() {
  const s = store.loadSettings();
  const found = store.findModel(s, 'asr');
  if (!found || needsAsrDownload(found, s.modelPath, store.modelDownloadUrl('asr'))) {
    // Meanwhile the model already here keeps working until the new one is complete.
    dl.download('asr').then(onAsrModelDownloaded).catch(() => {});
  } else {
    // A copy can remain when deleting it failed last time (e.g. the file was still locked).
    store.pruneStaleAsrModels(s).catch(() => {});
  }
  if (s.translateTo !== 'off' && !store.findModel(s, 'mt')) {
    dl.download('mt').then(() => send('mt:status', mt.getStatus())).catch(() => {});
  }
}
ipcMain.handle('dl:state', (_e, kind: store.ModelKind) => dl.getState(kind));
ipcMain.handle('dl:start', (_e, kind: store.ModelKind) => {
  dl.download(kind).then(() => (kind === 'asr' ? onAsrModelDownloaded() : send('mt:status', mt.getStatus()))).catch(() => {});
});
ipcMain.handle('dl:cancel', (_e, kind: store.ModelKind) => dl.cancel(kind));

ipcMain.handle('mt:status', () => mt.getStatus());
ipcMain.handle('mt:clearLive', () => { mt.clearLiveQueue(); });
ipcMain.handle('mt:setTarget', async (_e, to: string, accepted?: boolean) => {
  const s = store.saveSettings({ translateTo: to, ...(accepted ? { translateAccepted: true } : {}) });
  mt.clearLiveQueue();
  if (to !== 'off' && !store.findModel(s, 'mt')) ensureModels();
  send('mt:status', mt.getStatus());
  return s;
});

// macOS: speaker capture needs "Screen & System Audio Recording". 'granted' elsewhere.
ipcMain.handle('sys:screenAccess', () => (process.platform === 'darwin' ? systemPreferences.getMediaAccessStatus('screen') : 'granted'));
ipcMain.handle('sys:openScreenSettings', () => shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'));
// Capture problems are appended here so field issues can be diagnosed (no audio or text is logged).
ipcMain.on('log', (_e, line: string) => logLine(line));
ipcMain.handle('win:pin', () => {
  if (!win) return false;
  win.setAlwaysOnTop(!win.isAlwaysOnTop(), 'floating');
  return win.isAlwaysOnTop();
});

// ---------- recordings ----------

ipcMain.handle('rec:list', () => store.listRecordings());
ipcMain.handle('rec:get', (_e, id: string) => store.readMeta(id));

ipcMain.handle('rec:begin', async (_e, source: 'mic' | 'system' | 'mix') => {
  const m = await store.createRecording({ source, language: store.loadSettings().language, audioFile: 'audio.wav', status: 'recording' });
  await store.wavOpen(m);
  return m;
});
ipcMain.on('rec:append', (_e, id: string, pcm16: Uint8Array) => store.wavAppend(id, pcm16));
ipcMain.handle('rec:end', async (_e, id: string) => {
  const dur = await store.wavClose(id);
  return store.updateMeta(id, (m) => { m.durationSec = dur; if (m.status === 'recording') m.status = 'pending'; });
});

ipcMain.handle('rec:setStatus', (_e, id: string, status: store.RecStatus, error?: string) =>
  store.updateMeta(id, (m) => { m.status = status; m.error = error; }));
ipcMain.handle('rec:setDuration', (_e, id: string, sec: number) => store.updateMeta(id, (m) => { m.durationSec = sec; }));
ipcMain.handle('rec:clearSegments', (_e, id: string, language: string) =>
  store.updateMeta(id, (m) => { m.segments = []; m.language = language; m.status = 'transcribing'; m.error = undefined; }));
ipcMain.handle('rec:rename', (_e, id: string, title: string) => store.updateMeta(id, (m) => { m.title = title.trim() || m.title; }));
// Translate (or re-translate) every segment of a stored recording into the current target.
ipcMain.handle('rec:translate', async (e, id: string) => {
  const st = store.loadSettings();
  if (st.translateTo === 'off') return store.readMeta(id);
  const m = await store.readMeta(id);
  for (let i = 0; i < m.segments.length; i++) {
    const sg = m.segments[i];
    if (sg.trLang === st.translateTo && sg.tr) continue;
    const tr = await mt.translate(sg.text, st.translateTo);
    await store.updateMeta(id, (x) => { if (x.segments[i]) { x.segments[i].tr = tr; x.segments[i].trLang = st.translateTo; } });
    e.sender.send('rec:translateProgress', id, i + 1, m.segments.length);
  }
  return store.readMeta(id);
});
// Swap in a refined transcript, but only if the stored one is still what the refinement started from:
// a text the user edited in the meantime is never overwritten.
ipcMain.handle('rec:replaceSegments', async (_e, id: string, expected: string[], segments: store.Segment[]) => {
  let replaced = false;
  const meta = await store.updateMeta(id, (m) => {
    const now = m.segments.map((s) => s.text);
    if (now.length !== expected.length || now.some((t, i) => t !== expected[i])) return;
    m.segments = [...segments].sort((a, b) => a.start - b.start);
    replaced = true;
  });
  return { replaced, meta };
});
ipcMain.handle('rec:updateSegment', (_e, id: string, index: number, text: string) =>
  store.updateMeta(id, (m) => { if (m.segments[index]) m.segments[index].text = text; }));
ipcMain.handle('rec:delete', (_e, id: string) => store.trashRecording(id));
ipcMain.handle('rec:readAudio', async (_e, id: string) => {
  const m = await store.readMeta(id);
  return new Uint8Array(await fsp.readFile(store.audioPath(m)));
});

const AUDIO_EXT = ['wav', 'mp3', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'flac', 'webm', 'mp4', 'mov', 'wma'];
async function importFiles(paths: string[]) {
  const out: store.RecordingMeta[] = [];
  for (const p of paths) {
    const ext = path.extname(p).slice(1).toLowerCase();
    if (!AUDIO_EXT.includes(ext)) continue;
    const m = await store.createRecording({
      source: 'import', language: store.loadSettings().language, audioFile: `audio.${ext}`,
      status: 'pending', title: path.basename(p, path.extname(p)),
    });
    await fsp.copyFile(p, store.audioPath(m));
    out.push(m);
  }
  return out;
}
ipcMain.handle('rec:import', async () => {
  const r = await dialog.showOpenDialog(win!, {
    title: '音声ファイルを読み込む', properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Audio / Video', extensions: AUDIO_EXT }],
  });
  return r.canceled ? [] : importFiles(r.filePaths);
});
ipcMain.handle('rec:importPaths', (_e, paths: string[]) => importFiles(paths));

// Transcribe one speech segment and store it on the recording.
ipcMain.handle('asr:partial', (_e, pcm: Float32Array, language: string) => asr.transcribeIfIdle(pcm, language).catch(() => null));
// Live caption path: ASR runs first with a bounded queue; translation is decoupled into mt:live
// so caption text appears immediately and translation never starves speech recognition.
ipcMain.handle('asr:liveSegment', async (_e, id: string, start: number, end: number, pcm: Float32Array, language: string) => {
  const res = await asr.transcribeLive(pcm, language);
  if (res.status === 'skipped') return { status: 'skipped' as const };
  if (!res.text) return { status: 'empty' as const, waitMs: res.waitMs, runMs: res.runMs, audioSec: res.audioSec };
  const seg: store.Segment = { start, end, text: res.text };
  if (id) {
    await store.updateMeta(id, (m) => {
      m.segments.push(seg);
      m.segments.sort((a, b) => a.start - b.start);
    });
  }
  return { status: 'ok' as const, segment: seg, waitMs: res.waitMs, runMs: res.runMs, audioSec: res.audioSec };
});
ipcMain.handle('mt:live', async (_e, id: string, start: number, end: number, text: string, language: string, to: string) => {
  const st = store.loadSettings();
  if (to === 'off' || to === language || st.translateTo !== to || !store.findModel(st, 'mt')) {
    return { status: 'skipped' as const };
  }
  const res = await mt.translateLive(text, to);
  if (res.status === 'skipped' || !res.text) return { status: 'skipped' as const };
  if (id) {
    await store.updateMeta(id, (m) => {
      const target = m.segments.find((s) => s.start === start && s.end === end && s.text === text);
      if (target) { target.tr = res.text; target.trLang = to; }
    }).catch(() => {});
  }
  return { status: 'ok' as const, tr: res.text, trLang: to, waitMs: res.waitMs, runMs: res.runMs };
});
// Offline path (file import / post-recording refinement): lossless, lower priority than live captions.
ipcMain.handle('asr:segment', async (_e, id: string, start: number, end: number, pcm: Float32Array, language: string) => {
  const text = await asr.transcribeOffline(pcm, language);
  if (!text) return null;
  const seg: store.Segment = { start, end, text };
  const st = store.loadSettings();
  if (st.translateTo !== 'off' && st.translateTo !== language && store.findModel(st, 'mt')) {
    try { seg.tr = await mt.translate(text, st.translateTo); seg.trLang = st.translateTo; } catch { /* keep the transcript */ }
  }
  if (!id) return seg;            // refine pass collects segments before swapping them in
  await store.updateMeta(id, (m) => {
    m.segments.push(seg);
    m.segments.sort((a, b) => a.start - b.start);
  });
  return seg;
});

// ---------- export ----------

const ts = (sec: number, srt = false) => {
  const h = Math.floor(sec / 3600), mi = Math.floor((sec % 3600) / 60), s = Math.floor(sec % 60);
  const ms = Math.floor((sec % 1) * 1000);
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return srt ? `${p(h)}:${p(mi)}:${p(s)},${p(ms, 3)}` : (h ? `${h}:${p(mi)}:${p(s)}` : `${p(mi)}:${p(s)}`);
};

export function formatTranscript(m: store.RecordingMeta, fmt: 'txt' | 'txt-ts' | 'md' | 'srt'): string {
  if (fmt === 'srt') return m.segments.map((s, i) => `${i + 1}\n${ts(s.start, true)} --> ${ts(s.end, true)}\n${s.text}\n`).join('\n');
  if (fmt === 'txt') return m.segments.map((s) => s.text).join('\n') + '\n';
  if (fmt === 'txt-ts') return m.segments.map((s) => `[${ts(s.start)}] ${s.text}` + (s.tr ? `\n        ${s.tr}` : '')).join('\n') + '\n';
  return `# ${m.title}\n\n- 日時: ${new Date(m.createdAt).toLocaleString('ja-JP')}\n- 長さ: ${ts(m.durationSec)}\n\n` +
    m.segments.map((s) => `**[${ts(s.start)}]** ${s.text}` + (s.tr ? `\n> ${s.tr}` : '')).join('\n\n') + '\n';
}

ipcMain.handle('rec:export', async (_e, id: string, fmt: 'txt' | 'txt-ts' | 'md' | 'srt') => {
  const m = await store.readMeta(id);
  const ext = fmt === 'txt-ts' ? 'txt' : fmt;
  const safe = m.title.replace(/[\\/:*?"<>|]/g, '_');
  const r = await dialog.showSaveDialog(win!, { defaultPath: `${safe}.${ext}`, filters: [{ name: ext.toUpperCase(), extensions: [ext] }] });
  if (r.canceled || !r.filePath) return null;
  await fsp.writeFile(r.filePath, '﻿' + formatTranscript(m, fmt), 'utf8'); // BOM: Excel/Notepad-friendly on Windows
  return r.filePath;
});
ipcMain.handle('rec:exportAudio', async (_e, id: string) => {
  const m = await store.readMeta(id);
  const ext = path.extname(m.audioFile);
  const r = await dialog.showSaveDialog(win!, { defaultPath: m.title.replace(/[\\/:*?"<>|]/g, '_') + ext });
  if (r.canceled || !r.filePath) return null;
  await fsp.copyFile(store.audioPath(m), r.filePath);
  return r.filePath;
});
ipcMain.handle('rec:text', async (_e, id: string, fmt: 'txt' | 'txt-ts' | 'md' | 'srt') => formatTranscript(await store.readMeta(id), fmt));
ipcMain.handle('rec:reveal', async (_e, id: string) => shell.showItemInFolder(store.audioPath(await store.readMeta(id))));
