import { isTauriRuntime } from './ipc';

/**
 * Platform-correct mdasset URL:
 *   Windows/WebView2: http://mdasset.localhost/…
 *   macOS/WebKit:     mdasset://localhost/…
 *   plain-browser dev/test (no Tauri runtime): http://mdasset.test/… so the
 *   Playwright harness can fulfill image bytes via route interception — the
 *   same seam philosophy as the injected IPC backend.
 */
export function buildAssetUrl(documentId: string, assetId: string): string {
  const doc = encodeURIComponent(documentId);
  const asset = encodeURIComponent(assetId);
  if (typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent)) {
    return `http://mdasset.localhost/${doc}/${asset}`;
  }
  if (!isTauriRuntime()) {
    return `http://mdasset.test/${doc}/${asset}`;
  }
  return `mdasset://localhost/${doc}/${asset}`;
}
