import { useAppStore } from '../../documents/store';
import { describeFileError } from '../../shared/errors';
import { absolutePath } from '../../shared/fileActions';
import { invoke } from '../../shared/ipc';
import { isFileError } from '../../shared/types';

export const externalLink = /^(https?:|mailto:)/i;
const scheme = /^[a-z][a-z0-9+.-]*:/i;
const windowsPath = /^(?:[a-z]:[\\/]|\\\\)/i;
const encodedDrive = /^[a-z]:(?:%5c|%2f)/i;
const fileUrl = /^file:\/\//i;

export function linkKind(href: string | undefined) {
  const value = href?.trim();
  if (!value) return 'blocked';
  if (value.startsWith('#')) return 'anchor';
  if (externalLink.test(value)) return 'external';
  if (
    windowsPath.test(value) ||
    encodedDrive.test(value) ||
    fileUrl.test(value) ||
    !scheme.test(value)
  )
    return 'local';
  return 'blocked';
}

export function isWindowsPath(path: string) {
  return windowsPath.test(path);
}

const windowsRelativePath = /^\.\.?\\/;
const nonUrlScheme = /^[a-z][a-z0-9+.-]*:/i;

export function isWindowsBackslashPath(destination: string): boolean {
  const trimmed = destination.trim();
  if (!trimmed || !trimmed.includes('\\')) return false;
  if (externalLink.test(trimmed) || trimmed.startsWith('#')) return false;
  if (windowsPath.test(trimmed) || windowsRelativePath.test(trimmed)) return true;
  if (nonUrlScheme.test(trimmed)) return false;
  // Backslash followed by a path character (not Markdown link syntax punctuation)
  // indicates a Windows directory separator rather than a CommonMark escape.
  return /\\[^()<> "'\\]/.test(trimmed);
}

export function normalizeWindowsBackslashPath(destination: string): string {
  const trimmed = destination.trim();
  const unescapedSyntax = trimmed.replace(/\\([()])/g, '$1');
  if (unescapedSyntax.startsWith('\\\\')) return unescapedSyntax;
  return unescapedSyntax.replace(/\\+/g, '/');
}

export function fileLinkReference(path: string) {
  const normalized = isWindowsPath(path) ? absolutePath(path).replaceAll('\\', '/') : path;
  const reference = normalized
    .split('/')
    .map((part, index) =>
      index === 0 && /^[a-z]:$/i.test(part)
        ? part
        : encodeURIComponent(part).replace(/[!'()*]/g, (ch) => '%' + ch.charCodeAt(0).toString(16)),
    )
    .join('/');
  return isWindowsPath(path) && reference.startsWith('//') ? 'file:' + reference : reference;
}

export function showLinkError(error: unknown) {
  useAppStore.getState().pushToast(isFileError(error) ? describeFileError(error) : String(error));
}

export async function followMarkdownLink(documentId: string, href: string) {
  const raw = href.trim();
  const value = raw.startsWith('\\\\?\\') ? absolutePath(raw) : raw;
  const kind = linkKind(value);
  if (kind === 'external') {
    await invoke('open_external_url', { url: value });
  } else if (kind === 'anchor') {
    if (value.length > 1)
      useAppStore.getState().requestMarkdownNavigation(documentId, value.slice(1));
  } else if (kind === 'local') {
    const store = useAppStore.getState();
    const base = store.docs.find((doc) => doc.id === documentId)?.file?.path ?? '';
    const hash = value.indexOf('#');
    const fragment = hash < 0 ? undefined : value.slice(hash + 1);
    const target =
      base.startsWith('virtual:') && !fileUrl.test(value)
        ? value.split('#')[0]
        : await invoke('resolve_relative_target', { documentPath: base, reference: value });
    if (!target) return;
    const [authorized] = await invoke('authorize_paths', { paths: [target] });
    if (authorized) {
      await store.openPaths([authorized], { preview: true, markdownFragment: fragment });
    }
  }
}
