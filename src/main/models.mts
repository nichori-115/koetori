// Which speech-recognition model file to use, and which ones are no longer needed.
// Kept free of Electron so the rules can be unit-tested.

/** Cohere Transcribe 2 (2.0, 2B). About 40 % fewer Japanese errors on FLEURS than the old model. */
export const DEFAULT_ASR_MODEL_URL =
  'https://huggingface.co/handy-computer/cohere-transcribe-2.0-gguf/resolve/main/cohere-transcribe-2.0-Q5_K_M.gguf';

/** Cohere Transcribe 2 Nano (450M): about 4x faster and a quarter of the download, somewhat less accurate. */
export const NANO_ASR_MODEL_URL =
  'https://huggingface.co/handy-computer/cohere-transcribe-2.0-nano-gguf/resolve/main/cohere-transcribe-2.0-nano-Q5_K_M.gguf';

export type AsrSize = 'standard' | 'nano';

/** Models replaced by Cohere Transcribe 2: the app moves off these and deletes its own copies. */
const OBSOLETE_ASR = /cohere-transcribe-03-2026/i;

const baseName = (p: string) => p.split(/[\\/]/).pop() ?? p;

export function isAsrModelFile(name: string): boolean {
  return /cohere/i.test(name) && name.toLowerCase().endsWith('.gguf');
}

export function isObsoleteAsrModel(fileOrPath: string): boolean {
  return OBSOLETE_ASR.test(baseName(fileOrPath));
}

export function asrSizeOf(fileOrPath: string): AsrSize {
  return /nano/i.test(baseName(fileOrPath)) ? 'nano' : 'standard';
}

/** File name a download URL saves to. */
export function fileNameOfUrl(url: string, fallback = 'model.gguf'): string {
  try { return decodeURIComponent(new URL(url).pathname.split('/').pop() || fallback); } catch { return fallback; }
}

/**
 * Pick among candidate paths (in priority order): a current model of the wanted size, else any current
 * model (it keeps working while the wanted one downloads), else an obsolete one.
 */
export function pickAsrModel(paths: string[], want: AsrSize = 'standard'): string | null {
  const current = paths.filter((p) => !isObsoleteAsrModel(p));
  return current.find((p) => asrSizeOf(p) === want) ?? current[0] ?? paths[0] ?? null;
}

/**
 * The app should download `downloadUrl` when the model it found by itself is obsolete or of the other
 * size. A model the user picked explicitly is kept, and so is an organisation's download URL that still
 * points at an obsolete model of the same size (there would be nothing newer to fetch).
 */
export function needsAsrDownload(found: string | null, explicitPath: string, downloadUrl: string): boolean {
  if (!found || (explicitPath && explicitPath === found)) return false;
  const target = fileNameOfUrl(downloadUrl);
  if (asrSizeOf(found) !== asrSizeOf(target)) return true;
  return isObsoleteAsrModel(found) && !isObsoleteAsrModel(target);
}

/**
 * Model files (finished or partial downloads) among `names` that are no longer needed: obsolete models,
 * and current models of a size not in `keepSizes`. Protected paths are never listed.
 */
export function staleAsrFiles(names: string[], keepSizes: AsrSize[], protect: string[] = []): string[] {
  const keep = new Set(protect.filter(Boolean).map((p) => baseName(p).toLowerCase()));
  return names.filter((n) => {
    const lower = n.toLowerCase();
    if (!(lower.endsWith('.gguf') || lower.endsWith('.gguf.part'))) return false;
    if (!/cohere/i.test(n)) return false;
    if (!isObsoleteAsrModel(n) && keepSizes.includes(asrSizeOf(n))) return false;
    return !keep.has(lower.replace(/\.part$/, ''));
  });
}

/**
 * Sizes to keep, given the model in use and the wanted size. Nothing is deleted (null) while the model
 * in use is obsolete or missing: then no current model is complete yet.
 */
export function asrSizesToKeep(inUse: string | null, want: AsrSize): AsrSize[] | null {
  if (!inUse || isObsoleteAsrModel(inUse)) return null;
  return [...new Set([asrSizeOf(inUse), want])];
}
