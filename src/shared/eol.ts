import type { Eol } from './types';

/**
 * Encode canonical LF text back to the file's EOL/BOM style. This mirrors
 * src-tauri/src/files.rs::encode_text — the Rust side performs the actual
 * encoding at save time; this helper exists for symmetry, round-trip tests,
 * and future client-side previews.
 */
export function encodeLfToEol(text: string, eol: Eol, hasBom: boolean): string {
  let body = text;
  if (eol === 'crlf') {
    body = body
      .split('\n')
      .map((segment) => segment.replace(/\r$/, ''))
      .join('\r\n');
  }
  return hasBom ? `\uFEFF${body}` : body;
}
