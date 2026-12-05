const SEARCH_TARGET = '[data-document-search]';
const SEARCHABLE_VIEW = '.document-view[data-search-scope]';
const searchTargets = new WeakMap<
  HTMLElement,
  { scope: string; open: (replace: boolean) => void; close?: () => void }
>();
const pending = new WeakMap<Element, { scope: string; replace: boolean }>();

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
