/**
 * Shared cross-channel action dedup (review 2026-11-03 boundary item).
 *
 * Native menu accelerators can arrive BOTH as the Rust menu event and as a
 * WebView keydown on some platforms (WKWebView/WebView2). The dedup window
 * below is keyed by action name and shared by BOTH channels — useShortcuts
 * (keydown) and useAppEvents (mivark://menu) — so a double fire runs the
 * action exactly once (spec: "必须用端到端测试证明只执行一次").
 */
const DEDUP_MS = 30;
const lastFire = new Map<string, number>();

export function fireOnce(action: string, fn: () => void): void {
  const now = Date.now();
  const prev = lastFire.get(action) ?? 0;
  if (now - prev < DEDUP_MS) return;
  lastFire.set(action, now);
  fn();
}
