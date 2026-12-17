// Footer name of the speech model in use, from its file name, so an old model is visible at a glance.
export function asrModelLabel(modelPath: string | null | undefined): string {
  const name = (modelPath ?? '').split(/[\\/]/).pop() ?? '';
  if (/03-2026/i.test(name)) return 'Cohere Transcribe 03-2026（旧モデル）';
  const v2 = /transcribe-2(\.0)?\b|transcribe-2\.0/i.test(name);
  const nano = /nano/i.test(name);
  if (v2) return `Cohere Transcribe 2${nano ? ' Nano' : ''}`;
  return `Cohere Transcribe${nano ? ' Nano' : ''}`;
}
