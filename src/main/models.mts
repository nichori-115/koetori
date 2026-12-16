// Which speech-recognition model file to use, and which ones are obsolete.
// Kept free of Electron so the rules can be unit-tested.

/** Cohere Transcribe 2 (2.0). Same size class as the old model, about 40 % fewer Japanese errors on FLEURS. */
export const DEFAULT_ASR_MODEL_URL =
  'https://huggingface.co/handy-computer/cohere-transcribe-2.0-gguf/resolve/main/cohere-transcribe-2.0-Q5_K_M.gguf';

/** Models replaced by Cohere Transcribe 2: the app moves off these and deletes its own copies. */
const OBSOLETE_ASR = /cohere-transcribe-03-2026/i;

const baseName = (p: string) => p.split(/[\\/]/).pop() ?? p;

export function isAsrModelFile(name: string): boolean {
  return /cohere/i.test(name) && name.toLowerCase().endsWith('.gguf');
}

export function isObsoleteAsrModel(fileOrPath: string): boolean {
  return OBSOLETE_ASR.test(baseName(fileOrPath));
}

/** File name a download URL saves to. */
export function fileNameOfUrl(url: string, fallback = 'model.gguf'): string {
  try { return decodeURIComponent(new URL(url).pathname.split('/').pop() || fallback); } catch { return fallback; }
}

/** Pick among candidate paths (in priority order): the first current model, else the first obsolete one. */
export function pickAsrModel(paths: string[]): string | null {
  return paths.find((p) => !isObsoleteAsrModel(p)) ?? paths[0] ?? null;
}

/**
 * The app should fetch the current model when it found only an obsolete one by itself.
 * A model the user picked explicitly is kept, and so is an organisation's download URL that still
 * points at an obsolete model (there would be nothing newer to fetch).
 */
export function needsAsrUpgrade(found: string | null, explicitPath: string, downloadUrl: string): boolean {
  if (!found || (explicitPath && explicitPath === found)) return false;
  return isObsoleteAsrModel(found) && !isObsoleteAsrModel(fileNameOfUrl(downloadUrl));
}

/** Obsolete model files (finished or partial downloads) among `names`, except the protected paths. */
export function obsoleteAsrFiles(names: string[], protect: string[] = []): string[] {
  const keep = new Set(protect.filter(Boolean).map((p) => baseName(p).toLowerCase()));
  return names.filter((n) => {
    const lower = n.toLowerCase();
    if (!(lower.endsWith('.gguf') || lower.endsWith('.gguf.part'))) return false;
    if (!isObsoleteAsrModel(n)) return false;
    return !keep.has(lower.replace(/\.part$/, ''));
  });
}
