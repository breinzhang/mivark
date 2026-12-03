import { defaultLocale, isLocale, translate, type Locale, type Translator } from './messages';

const STORAGE_KEY = 'mivark.locale';

function loadLocale(): Locale {
  try {
    const saved = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (isLocale(saved)) return saved;
  } catch {
    // Storage can be unavailable in a restricted WebView.
  }
  return defaultLocale;
}

let locale = loadLocale();
const listeners = new Set<() => void>();

export const getLocale = (): Locale => locale;
export const t: Translator = (key, params) => translate(locale, key, params);

export function subscribeLocale(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function applyLocale(next: Locale): void {
  if (locale === next) return;
  locale = next;
  // Reconfiguring an editor can tear down and register its locale listener.
  // Notify the subscriptions from before the change once.
  for (const listener of [...listeners]) {
    if (listeners.has(listener)) listener();
  }
}

export function setLocale(next: Locale): void {
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // The current window can still switch languages for this session.
  }
  applyLocale(next);
}

export function syncLocale(event: StorageEvent): void {
  if (event.key === STORAGE_KEY || event.key === null) applyLocale(loadLocale());
}
