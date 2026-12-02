import zhCN from './zh-CN.json';
import en from './en.json';
import ja from './ja.json';

export const locales = {
  'zh-CN': '简体中文',
  en: 'English',
  ja: '日本語',
} as const;

export type Locale = keyof typeof locales;
export type MessageKey = keyof typeof zhCN;
export type MessageParams = Readonly<Record<string, string | number>>;
export type Translator = (key: MessageKey, params?: MessageParams) => string;

export const defaultLocale: Locale = 'zh-CN';

export function isLocale(value: unknown): value is Locale {
  return typeof value === 'string' && Object.hasOwn(locales, value);
}

const catalogs = { 'zh-CN': zhCN, en, ja } satisfies Record<Locale, Record<MessageKey, string>>;

export function createTranslator(locale: Locale): Translator {
  return (key, params) => translate(locale, key, params);
}

export function translate(locale: Locale, key: MessageKey, params?: MessageParams): string {
  const message = catalogs[locale][key];
  return params
    ? message.replace(/\{(\w+)\}/g, (match, name: string) => String(params[name] ?? match))
    : message;
}
