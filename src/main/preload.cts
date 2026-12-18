import { contextBridge, ipcRenderer, webUtils } from 'electron';

const inv = (ch: string) => (...a: unknown[]) => ipcRenderer.invoke(ch, ...a);
const on = (ch: string) => (fn: (...a: unknown[]) => void) => {
  const h = (_e: unknown, ...a: unknown[]) => fn(...a);
  ipcRenderer.on(ch, h);
  return () => { ipcRenderer.removeListener(ch, h); };
};

contextBridge.exposeInMainWorld('api', {
  platform: process.platform,
  getSettings: inv('settings:get'),
  setSettings: inv('settings:set'),
  asrStatus: inv('asr:status'),
  asrLoad: inv('asr:load'),
  asrDevices: inv('asr:devices'),
  pickModel: inv('asr:pickModel'),
  openModelsDir: inv('asr:openModelsDir'),
  dlState: inv('dl:state'),
  dlStart: inv('dl:start'),
  dlCancel: inv('dl:cancel'),
  mtStatus: inv('mt:status'),
  mtSetTarget: inv('mt:setTarget'),
  clearLiveMt: inv('mt:clearLive'),
  pin: inv('win:pin'),
  screenAccess: inv('sys:screenAccess'),
  openScreenSettings: inv('sys:openScreenSettings'),
  log: (line: string) => ipcRenderer.send('log', line),
  translateRecording: inv('rec:translate'),
  translateLive: inv('mt:live'),
  transcribeLiveSegment: inv('asr:liveSegment'),
  transcribeSegment: inv('asr:segment'),
  transcribePartial: inv('asr:partial'),
  list: inv('rec:list'),
  get: inv('rec:get'),
  begin: inv('rec:begin'),
  append: (id: string, pcm16: Uint8Array) => ipcRenderer.send('rec:append', id, pcm16),
  end: inv('rec:end'),
  setStatus: inv('rec:setStatus'),
  setDuration: inv('rec:setDuration'),
  clearSegments: inv('rec:clearSegments'),
  rename: inv('rec:rename'),
  updateSegment: inv('rec:updateSegment'),
  replaceSegments: inv('rec:replaceSegments'),
  remove: inv('rec:delete'),
  readAudio: inv('rec:readAudio'),
  importDialog: inv('rec:import'),
  importFiles: (files: File[]) => ipcRenderer.invoke('rec:importPaths', files.map((f) => webUtils.getPathForFile(f))),
  exportText: inv('rec:export'),
  exportAudio: inv('rec:exportAudio'),
  text: inv('rec:text'),
  reveal: inv('rec:reveal'),
  onAsrStatus: on('asr:status'),
  onDownloadProgress: on('dl:progress'),
  onMtStatus: on('mt:status'),
  onTranslateProgress: on('rec:translateProgress'),
  onHotkey: on('hotkey:toggle'),
});
