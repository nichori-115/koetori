// Keeps the spoken language and the translation target from being the same language
// (e.g. English → English), by swapping the other side when the user changes one of them.

const TR_OF_ASR: Record<string, string> = { ja: 'ja', en: 'en', zh: 'zh-hans', ko: 'ko' };
const ASR_OF_TR: Record<string, string> = { ja: 'ja', en: 'en', 'zh-hans': 'zh', 'zh-hant': 'zh', ko: 'ko' };

/** Translation target that means the same language as a speech language, or null. */
export const trOfAsr = (lang: string): string | null => TR_OF_ASR[lang] ?? null;

const sameLanguage = (lang: string, to: string) => to !== 'off' && ASR_OF_TR[to] === lang;

/**
 * The spoken language changed from `prev` to `lang`. If that now equals the translation target,
 * return the new target: the language just left, or English/Japanese. Otherwise null (no change).
 */
export function targetAfterLanguageChange(prev: string, lang: string, to: string): string | null {
  if (!sameLanguage(lang, to)) return null;
  const back = trOfAsr(prev);
  if (back && !sameLanguage(lang, back)) return back;
  return lang === 'en' ? 'ja' : 'en';
}

/**
 * The translation target changed from `prev` to `to`. If it now equals the spoken language,
 * return the new spoken language: the old target's language, or English/Japanese. Otherwise null.
 */
export function languageAfterTargetChange(lang: string, prev: string, to: string): string | null {
  if (!sameLanguage(lang, to)) return null;
  const back = prev !== 'off' ? ASR_OF_TR[prev] : undefined;
  if (back && back !== lang) return back;
  return lang === 'en' ? 'ja' : 'en';
}
