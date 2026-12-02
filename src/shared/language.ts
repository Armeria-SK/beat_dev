import { DEFAULT_LANGUAGE, type AppConfig, type Language } from '../config/schema.ts';

// 言語は 1 つ（英語）。引数は P1 で消す
export function languageOf(_config: AppConfig): Language {
  return DEFAULT_LANGUAGE;
}

// この PC の言語の主な部分（ja-JP → ja）。読めなければ en
export function systemLanguage(): string {
  try { return new Intl.Locale(Intl.DateTimeFormat().resolvedOptions().locale).language || 'en'; } catch { return 'en'; }
}

// 持ち主が読む言語の札。説明の言語が ja / en ならそれ、auto なら製品の文書の言語、無ければこの PC の言語
export function ownerLanguageTag(config: AppConfig, docLanguage?: string | null, system: () => string = systemLanguage): string {
  if (config.ui.explainLanguage !== 'auto') return config.ui.explainLanguage;
  return docLanguage || system();
}
