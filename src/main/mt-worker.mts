// Runs in an Electron utilityProcess. llama.cpp (node-llama-cpp) and transcribe.cpp each ship
// their own ggml; loading both into one process crashes, so translation lives here, isolated.
import type { LlamaModel, LlamaContext, LlamaCompletion } from 'node-llama-cpp';
import os from 'node:os';
import { resolveThreads } from './scheduler.mjs';

type Msg = { id: number; type: 'load'; modelPath: string; threads?: number } | { id: number; type: 'translate'; text: string; to: string } | { id: number; type: 'unload' };
const port = (process as unknown as { parentPort: { on(ev: 'message', fn: (e: { data: Msg }) => void): void; postMessage(m: unknown): void } }).parentPort;
// Translation is lower priority than live audio capture and speech recognition.
try { os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* not permitted */ }

let model: LlamaModel | null = null;
let ctx: LlamaContext | null = null;
let completion: LlamaCompletion | null = null;
let gpu = '';
let loaded = '';
let loadedPath = '';

async function load(p: string, threads = 0) {
  const key = `${p}|${threads}`;
  if (loaded === key && completion) return;
  await unload();
  const { getLlama, LlamaCompletion } = await import('node-llama-cpp');
  const llama = await getLlama({ build: 'never', maxThreads: 0 });
  gpu = String(llama.gpu || 'cpu');
  const nThreads = resolveThreads(threads, os.availableParallelism(), llama.cpuMathCores);
  model = await llama.loadModel({ modelPath: p });
  ctx = await model.createContext({ contextSize: 2048, threads: nThreads });
  completion = new LlamaCompletion({ contextSequence: ctx.getSequence() });
  loaded = key;
  loadedPath = p;
}
async function unload() {
  completion?.dispose(); completion = null;
  await ctx?.dispose(); ctx = null;
  await model?.dispose(); model = null;
  loaded = '';
  loadedPath = '';
}
const esc = (s: string) => s.replace(/<\|plamo:[a-z]+\|>|<｜hy_[^｜]*｜>/g, '');
// Hy-MT3 wants the full language name in the instruction.
const LANG: Record<string, string> = { en: 'English', ja: 'Japanese', 'zh-hans': 'Simplified Chinese', 'zh-hant': 'Traditional Chinese', ko: 'Korean' };
const isHy = () => /hy-mt/i.test(loadedPath);

let chain: Promise<unknown> = Promise.resolve();
port.on('message', ({ data: m }) => {
  chain = chain.then(async () => {
    try {
      if (m.type === 'load') { await load(m.modelPath, m.threads ?? 0); port.postMessage({ id: m.id, ok: true, gpu }); }
      else if (m.type === 'unload') { await unload(); port.postMessage({ id: m.id, ok: true }); }
      else {
        if (!completion) throw new Error('model not loaded');
        const maxTokens = Math.min(1024, m.text.length * 4 + 64);
        // Greedy decoding: captions should not change wording between runs.
        const out = isHy()
          // Control tokens must be tokenized as special tokens; the user text never is.
          ? await completion.generateCompletion([
            ...model!.tokenize('<｜hy_begin▁of▁sentence｜><｜hy_User｜>', true),
            ...model!.tokenize(`Translate the following text into ${LANG[m.to] ?? m.to}. Note that you should only output the translated result without any additional explanation:\n\n${esc(m.text)}`),
            ...model!.tokenize('<｜hy_Assistant｜>', true)],
            { maxTokens, temperature: 0, repeatPenalty: { penalty: 1.05 }, customStopTriggers: ['<｜hy_place▁holder▁no▁2｜>', '<｜hy_User｜>'] })
          : await completion.generateCompletion(
            `<|plamo:tag|>dataset<|plamo:msg|>translation<|plamo:tag|>input<|plamo:msg|>${esc(m.text)}` +
            `<|plamo:tag|>output<|plamo:key|>lang<|plamo:val|>${m.to}<|plamo:msg|>`,
            { maxTokens, temperature: 0, customStopTriggers: ['<|plamo:tag|>', '<|plamo:bos|>'] });
        port.postMessage({ id: m.id, ok: true, text: out.trim() });
      }
    } catch (e) {
      port.postMessage({ id: m.id, ok: false, error: (e as Error).message });
    }
  });
});
