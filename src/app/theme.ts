import { useEffect } from 'react';
import { useAppStore } from '../documents/store';
import { isTauriRuntime } from '../shared/ipc';

/** Apply theme preference to <html data-theme> and to the native window. */
export function useTheme(): void {
  const theme = useAppStore((s) => s.prefs.theme);
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = theme;
    root.style.colorScheme = theme;
    if (isTauriRuntime()) {
      void import('@tauri-apps/api/window')
        .then(({ getCurrentWindow }) => getCurrentWindow().setTheme(theme))
        .catch(() => undefined);
    }
  }, [theme]);
}
