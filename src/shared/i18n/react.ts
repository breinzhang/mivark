import { useSyncExternalStore } from 'react';
import { getLocale, subscribeLocale } from './locale';
import { type Locale, type Translator, createTranslator, defaultLocale } from './messages';

const translators = {
  'zh-CN': createTranslator('zh-CN'),
  en: createTranslator('en'),
  ja: createTranslator('ja'),
} satisfies Record<Locale, Translator>;

export function useLocale(): Locale {
  return useSyncExternalStore(subscribeLocale, getLocale, () => defaultLocale);
}

export function useTranslation(): Translator {
  return translators[useLocale()];
}
