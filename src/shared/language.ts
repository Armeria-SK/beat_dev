import { DEFAULT_LANGUAGE, type AppConfig, type Language } from '../config/schema.ts';

// 言語は 1 つ（英語）。引数は P1 で消す
export function languageOf(_config: AppConfig): Language {
  return DEFAULT_LANGUAGE;
}

export function systemLocale(): string { return Intl.DateTimeFormat().resolvedOptions().locale; }

// この PC の言語の主な部分（ja-JP → ja）。読めなければ en
export function systemLanguage(locale: () => string = systemLocale): string {
  try { return new Intl.Locale(locale()).language || 'en'; } catch { return 'en'; }
}

// 考える役・調べる頼みの言語の札。説明の言語（auto 以外）→ 持ち主が選んだ文書の言語 → この PC の言語（見つけただけの文書の言語は使わない）
export function systemFirstTag(config: AppConfig, doc: { doc_language: string | null; doc_language_pinned: number } | undefined, system: () => string = systemLanguage): string {
  if (config.ui.explainLanguage !== 'auto') return config.ui.explainLanguage;
  return (doc?.doc_language_pinned === 1 ? doc.doc_language : null) || system();
}

// 持ち主が読む言語の札。説明の言語が ja / en ならそれ、auto なら製品の文書の言語（無ければ undefined）
export function ownerLanguageTag(config: AppConfig, docLanguage?: string | null): string | undefined {
  return config.ui.explainLanguage === 'auto' ? docLanguage || undefined : config.ui.explainLanguage;
}
