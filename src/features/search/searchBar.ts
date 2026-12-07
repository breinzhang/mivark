import { subscribeLocale, t } from '../../shared/i18n/locale';
import type { MessageKey } from '../../shared/i18n/messages';
import { SearchQuery } from '@codemirror/search';

const icons = {
  find: 'M10 4a6 6 0 1 0 0 12 6 6 0 0 0 0-12Zm4.5 10.5L21 21',
  case: 'm3 16 4-9 4 9M4.5 13h5m10.5 3v-5a2.5 2.5 0 0 0-4.5-1.5M20 13h-2.5a1.5 1.5 0 0 0 0 3H20',
  word: 'm3 7 2 6 2-4 2 4 2-6m9-3v9h-2a3 3 0 0 1 0-6h2M3 18h18',
  regex: 'M4 17h.01M14 5v10m-4.3-7.5 8.6 5m0-5-8.6 5',
  previous: 'm7 14 5-5 5 5',
  next: 'm7 10 5 5 5-5',
  close: 'm6 6 12 12M6 18 18 6',
  select: 'M9 4H4v5m11-5h5v5M4 15v5h5m11-5v5h-5M8 9h6m-6 6h8',
  replace: 'M5 8h9m-3-3 3 3-3 3m-1 5h9m-6-3-3 3 3 3',
  replaceAll: 'M5 8h14m-3-3 3 3-3 3M5 16h14m-3-3 3 3-3 3',
} as const;

type Icon = keyof typeof icons;

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  return node;
}

function icon(name: Icon): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', icons[name]);
  svg.append(path);
  return svg;
}

function button(name: Icon, run: () => void): HTMLButtonElement {
  const node = element('button', 'search-button');
  node.type = 'button';
  node.name = name;
  node.append(icon(name));
  node.onclick = run;
  return node;
}

function field(name: string): HTMLInputElement {
  const node = element('input', 'document-search-input');
  node.name = name;
  node.autocomplete = 'off';
  node.spellcheck = false;
  return node;
}

export function createSearchBar({
  query: initialQuery,
  literal = false,
  onQuery,
  navigate,
  close,
  selectAll,
  replace,
  onReplaceToggle,
}: {
  query?: SearchQuery;
  literal?: boolean;
  onQuery(query: SearchQuery): void;
  navigate(direction: 1 | -1): void;
  close(): void;
  selectAll?: () => void;
  replace?: (all: boolean) => void;
  onReplaceToggle?: (open: boolean) => void;
}) {
  let query = initialQuery ?? new SearchQuery({ search: '', literal });
  let countStatus: MessageKey | undefined;
  const dom = element('div', 'document-search');
  dom.setAttribute('role', 'search');

  const main = element('div', 'search-row');
  const box = element('div', 'search-field');
  const find = field('search');
  find.setAttribute('main-field', 'true');
  box.append(icon('find'), find);
  const replacement = field('replace');
  const options = {
    caseSensitive: { icon: 'case', label: 'caseSensitive' },
    wholeWord: { icon: 'word', label: 'wholeWord' },
    regexp: { icon: 'regex', label: 'regexp' },
  } as const;
  const flags = literal
    ? (['caseSensitive'] as const)
    : (Object.keys(options) as (keyof typeof options)[]);
  const toggles = flags.map((flag) => {
    const option = options[flag];
    const control = button(option.icon, () => {
      commit({ [flag]: !query[flag] });
    });
    return { flag, control, label: option.label };
  });
  box.append(...toggles.map(({ control }) => control));
  const previous = button('previous', () => navigate(-1));
  const next = button('next', () => navigate(1));
  const count = element('output', 'search-count');
  count.setAttribute('aria-live', 'polite');
  const select = selectAll ? button('select', selectAll) : null;
  const clear = button('close', close);

  const replacementRow = element('div', 'search-row search-replace-row');
  replacementRow.hidden = true;
  const replaceOne = button('replace', () => replace?.(false));
  const replaceAll = button('replaceAll', () => replace?.(true));
  const replaceToggle = button('replace', () => {
    const open = replacementRow.hidden === true;
    setReplaceOpen(open);
    onReplaceToggle?.(open);
  });
  replaceToggle.name = 'toggleReplace';
  main.append(box);
  if (replace) {
    main.append(replaceToggle);
    const replaceBox = element('div', 'search-field');
    replaceBox.append(icon('replace'), replacement);
    const actions = element('div', 'search-replace-actions');
    actions.append(replaceOne, replaceAll);
    replacementRow.append(replaceBox, actions);
  }
  const navigation = element('div', 'search-navigation');
  navigation.append(previous, next, count);
  if (select) navigation.append(select);
  main.append(navigation, clear);
  dom.append(main);
  if (replace) dom.append(replacementRow);

  function setQuery(value: SearchQuery) {
    query = value;
    if (find.value !== query.search) find.value = query.search;
    if (replacement.value !== query.replace) replacement.value = query.replace;
    for (const { flag, control } of toggles) {
      control.setAttribute('aria-pressed', String(query[flag]));
    }
    updateValidity();
  }

  function updateValidity() {
    const invalid = !!query.search && !query.valid;
    find.setAttribute('aria-invalid', String(invalid));
    find.title = invalid ? t('invalidRegexp') : '';
  }

  function commit(patch?: Partial<SearchQuery>) {
    const next = new SearchQuery({
      ...query,
      search: find.value,
      replace: replacement.value,
      ...patch,
    });
    if (next.eq(query)) return;
    setQuery(next);
    onQuery(next);
  }

  function setReplaceOpen(open: boolean) {
    if (!replace) return;
    if (!open && replacementRow.contains(document.activeElement)) find.focus();
    replacementRow.hidden = !open;
    replaceToggle.setAttribute('aria-expanded', String(open));
    updateReplaceLabel();
  }

  function labelButton(button: HTMLButtonElement, label: string) {
    button.title = label;
    button.setAttribute('aria-label', label);
  }

  function updateReplaceLabel() {
    labelButton(replaceToggle, t(replacementRow.hidden ? 'showReplace' : 'hideReplace'));
  }

  function translateLabels() {
    dom.setAttribute('aria-label', t('documentSearch'));
    for (const [input, label] of [
      [find, t('find')],
      [replacement, t('replace')],
    ] as const) {
      input.placeholder = label + '…';
      input.setAttribute('aria-label', label);
    }
    for (const { control, label } of toggles) labelButton(control, t(label));
    labelButton(previous, t('previousMatch'));
    labelButton(next, t('nextMatch'));
    labelButton(clear, t('closeSearch'));
    if (select) labelButton(select, t('selectMatches'));
    labelButton(replaceOne, t('replace'));
    labelButton(replaceAll, t('replaceAll'));
    updateReplaceLabel();
    updateValidity();
    if (countStatus) count.value = t(countStatus);
  }

  function setCount(index: number, total: number, capped = false, status?: MessageKey) {
    countStatus = status;
    count.value = status
      ? t(status)
      : query.search && !query.valid
        ? '—'
        : `${index}/${total}${capped ? '+' : ''}`;
    previous.disabled = next.disabled = replaceOne.disabled = replaceAll.disabled = total === 0;
    if (select) select.disabled = total === 0;
  }

  find.oninput = replacement.oninput = () => commit();
  dom.onkeydown = (event) => {
    if (event.isComposing || (event.key === 'Enter' && event.keyCode === 229)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === 'Enter' && event.target === find) {
      event.preventDefault();
      navigate(event.shiftKey ? -1 : 1);
    } else if (event.key === 'Enter' && event.target === replacement) {
      event.preventDefault();
      replace?.(false);
    }
  };

  setQuery(query);
  setReplaceOpen(false);
  setCount(0, 0);
  translateLabels();
  const dispose = subscribeLocale(translateLabels);
  return {
    dispose,
    dom,
    setQuery,
    setCount,
    setReplaceOpen,
    get replaceOpen() {
      return !replacementRow.hidden;
    },
    focus() {
      find.focus();
      find.select();
    },
  };
}
