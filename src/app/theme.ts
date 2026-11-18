import { useEffect } from 'react';
import { useAppStore } from '../documents/store';
import { isTauriRuntime } from '../shared/ipc';

/** Apply theme preference to <html data-theme> and follow the system. */
export function useTheme(): void {
  const theme = useAppStore((s) => s.prefs.theme);
  useEffect(() => {
    const root = document.documentElement;
    const apply = (mode: 'light' | 'dark') => {
      root.dataset.theme = mode;
      root.style.colorScheme = mode;
      // Native window chrome (title bar) follows in Tauri; best-effort — a
      // missing permission or unsupported platform must not break the webview.
      if (isTauriRuntime()) {
        void import('@tauri-apps/api/window')
          .then(({ getCurrentWindow }) => getCurrentWindow().setTheme(mode))
          .catch(() => undefined);
      }
    };
    if (theme === 'system') {
      const mq = window.matchMedia('(prefers-color-scheme: dark)');
      apply(mq.matches ? 'dark' : 'light');
      const onChange = (e: MediaQueryListEvent) => apply(e.matches ? 'dark' : 'light');
      mq.addEventListener('change', onChange);
      return () => mq.removeEventListener('change', onChange);
    }
    apply(theme);
    return undefined;
  }, [theme]);
}
