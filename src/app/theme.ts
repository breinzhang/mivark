import { useEffect, useLayoutEffect } from 'react';
import { useAppStore } from '../documents/store';
import { isTauriRuntime } from '../shared/ipc';
import { getTheme, THEME_CHANGE_EVENT } from '../shared/themes';

let nativeThemeQueue = Promise.resolve();

export function useTheme(): void {
  const theme = useAppStore((s) => s.prefs.theme);
  const scheme = getTheme(theme)?.scheme ?? 'light';

  useLayoutEffect(() => {
    const root = document.documentElement;
    if (root.dataset.theme === theme && root.dataset.themeScheme === scheme) return;
    root.dataset.theme = theme;
    root.dataset.themeScheme = scheme;
    root.style.colorScheme = scheme;
    document.dispatchEvent(new Event(THEME_CHANGE_EVENT));
  }, [theme, scheme]);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let cancelled = false;
    // Finish the in-flight update before applying the latest scheme.
    nativeThemeQueue = nativeThemeQueue
      .then(async () => {
        if (cancelled) return;
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        if (!cancelled) await getCurrentWindow().setTheme(scheme);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [scheme]);
}
