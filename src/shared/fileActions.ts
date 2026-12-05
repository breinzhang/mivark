import { t } from './i18n/locale';
import { invoke } from './ipc';

export const isMac = /Mac/.test(navigator.platform);
export const revealLabelKey = isMac ? 'revealFinder' : 'revealFolder';

export const revealPath = (path: string) => invoke('reveal_path', { path });

export async function copyText(text: string): Promise<void> {
  if (navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Older WebViews may deny the Clipboard API.
    }
  }
  const field = document.createElement('textarea');
  field.value = text;
  field.className = 'clipboard-field';
  const previous = document.activeElement;
  document.body.append(field);
  try {
    field.select();
    if (!document.execCommand('copy')) throw new Error(t('clipboardWriteFailed'));
  } finally {
    field.remove();
    if (previous instanceof HTMLElement) previous.focus({ preventScroll: true });
  }
}

export function absolutePath(path: string): string {
  const clean = path.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\(?=[A-Za-z]:)/, '');
  return clean.replace(/^([A-Za-z]:)[\\/]?/, '$1\\');
}

function pathSeparator(path: string): string {
  if (/^[A-Za-z]:\//.test(path)) return '/';
  return path.startsWith('/') ? '/' : '\\';
}

export function pathName(path: string): string {
  const separator = pathSeparator(path);
  const trimmed = path.endsWith(separator) ? path.slice(0, -1) : path;
  return trimmed.slice(trimmed.lastIndexOf(separator) + 1) || path;
}

export function joinPath(directory: string, name: string): string {
  const separator = pathSeparator(directory);
  return directory.endsWith(separator) ? directory + name : directory + separator + name;
}

export function isPathWithin(path: string, directory: string): boolean {
  return path === directory || path.startsWith(joinPath(directory, ''));
}

export function parentPath(path: string): string | null {
  const separator = pathSeparator(path);
  const index = path.lastIndexOf(separator);
  const root =
    path.match(/^(?:\\\\\?\\)?[A-Za-z]:[\\/]|^\//)?.[0] ??
    path.match(/^(?:\\\\\?\\UNC\\|\\\\)[^\\]+\\[^\\]+(?=\\|$)/i)?.[0];
  if (index < 0 || path === root) return null;
  return path.slice(0, Math.max(index, root?.length ?? 0)) || null;
}

function pathParts(path: string): { root: string; parts: string[]; windows: boolean } {
  const clean = absolutePath(path);
  const windows = /^[A-Za-z]:[\\/]/.test(clean) || clean.startsWith('\\\\');
  const normalized = windows ? clean.replaceAll('\\', '/') : clean;
  const root = normalized.match(/^(?:\/\/[^/]+\/[^/]+|[A-Za-z]:|\/)/)?.[0] ?? '';
  return { root, parts: normalized.slice(root.length).split('/').filter(Boolean), windows };
}

export function relativePath(path: string, workspace: string | null): string | null {
  const target = pathParts(path);
  if (!workspace) return target.parts.at(-1) ?? null;
  const base = pathParts(workspace);
  const compare = (value: string) => (base.windows ? value.toLowerCase() : value);
  if (base.windows !== target.windows || compare(base.root) !== compare(target.root)) return null;
  let common = 0;
  while (
    common < base.parts.length &&
    common < target.parts.length &&
    compare(base.parts[common]!) === compare(target.parts[common]!)
  )
    common++;
  return (
    [...Array<string>(base.parts.length - common).fill('..'), ...target.parts.slice(common)].join(
      '/',
    ) || '.'
  );
}
