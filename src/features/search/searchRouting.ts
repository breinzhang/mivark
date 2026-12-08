import { documentSearchCache } from '../../documents/editorRegistry';
import type { DocRecord } from '../../documents/model';
import { useAppStore } from '../../documents/store';

const SEARCH_TARGET = '[data-document-search]';
const SEARCHABLE_VIEW = '.document-view[data-search-scope]';
const searchTargets = new WeakMap<
  HTMLElement,
  { scope: string; open: (replace: boolean) => void; close?: () => void }
>();
const pending = new WeakMap<Element, { scope: string; replace: boolean }>();

export function documentSearchScope(doc: DocRecord): string | undefined {
  if (doc.kind === 'markdown') return doc.mode;
  if (doc.kind === 'json') return doc.jsonMode;
  if (doc.kind === 'text') return 'text';
  if (doc.kind === 'pdf') return 'pdf';
}

export function staysInSearchScope(docId: string, generation: number, scope: string): boolean {
  const doc = useAppStore.getState().docs.find((entry) => entry.id === docId);
  return !!doc && doc.generation === generation && documentSearchScope(doc) === scope;
}

export function searchCache(host: HTMLElement) {
  const view = host.closest<HTMLElement>(SEARCHABLE_VIEW);
  const id = view?.dataset.documentId;
  const scope = view?.dataset.searchScope;
  if (!id || !scope) return;
  const generation = Number(view.dataset.documentGeneration);
  const cache = documentSearchCache(id, `${scope}:${host.dataset.searchPane ?? ''}`);
  return { ...cache, canSave: () => staysInSearchScope(id, generation, scope) };
}

export function registerSearchTarget(
  host: HTMLElement,
  open: (replace: boolean) => void,
  close?: () => void,
) {
  const view = host.closest<HTMLElement>(SEARCHABLE_VIEW);
  const scope = view?.dataset.searchScope;
  if (!view || !scope) return () => undefined;

  const search = { scope, open, close };
  host.dataset.documentSearch = '';
  searchTargets.set(host, search);

  if (pending.has(view)) {
    queueMicrotask(() => {
      if (searchTargets.get(host) !== search) return;
      const request = pending.get(view);
      if (request && request.scope === view.dataset.searchScope) {
        searchInView(view, request.replace);
      }
    });
  }

  return () => {
    searchTargets.delete(host);
    delete host.dataset.documentSearch;
  };
}

export function requestDocumentSearch(
  replace = false,
  nextScope?: string,
  container?: HTMLElement | null,
): boolean {
  const pane = container ?? document.querySelector<HTMLElement>('[data-active-pane="true"]');
  const view = (pane ?? document).querySelector<HTMLElement>(SEARCHABLE_VIEW);
  return view ? searchInView(view, replace, nextScope) : false;
}

export function closeActiveDocumentSearch(): boolean {
  const view = document
    .querySelector('[data-active-pane="true"]')
    ?.querySelector<HTMLElement>(SEARCHABLE_VIEW);
  if (!view) return false;
  for (const host of view.querySelectorAll<HTMLElement>(SEARCH_TARGET)) {
    const target = searchTargets.get(host);
    if (
      target?.close &&
      target.scope === view.dataset.searchScope &&
      host.querySelector('.document-search:not([hidden])')
    ) {
      target.close();
      return true;
    }
  }
  return false;
}

function searchInView(view: HTMLElement, replace: boolean, scope = view.dataset.searchScope) {
  if (!scope) return false;
  if (scope !== view.dataset.searchScope) {
    pending.set(view, { scope, replace });
    return true;
  }

  const targets = Array.from(view.querySelectorAll<HTMLElement>(SEARCH_TARGET)).filter(
    (host) => searchTargets.get(host)?.scope === scope,
  );
  const target =
    targets.find((host) => host.contains(document.activeElement)) ??
    targets.find((host) => host.dataset.searchPane === view.dataset.searchActive) ??
    targets[0];
  if (!target) {
    // A shortcut immediately after switching modes can precede the lazy view.
    pending.set(view, { scope, replace });
    return true;
  }
  pending.delete(view);
  for (const peer of targets) {
    if (peer !== target) searchTargets.get(peer)?.close?.();
  }
  searchTargets.get(target)?.open(replace);
  return true;
}
