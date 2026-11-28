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

function button(name: Icon, label: string, run: () => void): HTMLButtonElement {
  const node = element('button', 'search-button');
  node.type = 'button';
  node.name = name;
  node.title = label;
  node.setAttribute('aria-label', label);
  node.append(icon(name));
  node.onclick = run;
  return node;
}

function field(name: string, label: string): HTMLInputElement {
  const node = element('input', 'document-search-input');
  node.name = name;
  node.placeholder = label + '…';
  node.setAttribute('aria-label', label);
  node.autocomplete = 'off';
  node.spellcheck = false;
  return node;
}

export function createSearchBar({
  query: initialQuery,
  onQuery,
  navigate,
  close,
  selectAll,
  replace,
}: {
  query?: SearchQuery;
  onQuery(query: SearchQuery): void;
  navigate(direction: 1 | -1): void;
  close(): void;
  selectAll?: () => void;
  replace?: (all: boolean) => void;
}) {
  let query = initialQuery ?? new SearchQuery({ search: '' });
  const dom = element('div', 'document-search');
  dom.setAttribute('role', 'search');
  dom.setAttribute('aria-label', '文档搜索');

  const main = element('div', 'search-row');
  const box = element('div', 'search-field');
  const find = field('search', '查找');
  find.setAttribute('main-field', 'true');
  box.append(icon('find'), find);
  const replacement = field('replace', '替换');
  const options = {
    caseSensitive: { icon: 'case', label: '区分大小写' },
    wholeWord: { icon: 'word', label: '全字匹配' },
    regexp: { icon: 'regex', label: '正则表达式' },
  } as const;
  const toggles = Object.entries(options).map(([key, option]) => {
    const flag = key as keyof typeof options;
    const control = button(option.icon, option.label, () => {
      commit({ [flag]: !query[flag] });
    });
    return { flag, control };
  });
  box.append(...toggles.map(({ control }) => control));
  const previous = button('previous', '上一个匹配', () => navigate(-1));
  const next = button('next', '下一个匹配', () => navigate(1));
  const count = element('output', 'search-count');
  count.setAttribute('aria-live', 'polite');
  const select = selectAll ? button('select', '全选匹配', selectAll) : null;
  const clear = button('close', '关闭搜索', close);

  const replacementRow = element('div', 'search-row search-replace-row');
  replacementRow.hidden = true;
  const replaceOne = button('replace', '替换', () => replace?.(false));
  const replaceAll = button('replaceAll', '全部替换', () => replace?.(true));
  const replaceToggle = button('replace', '显示替换', () => {
    setReplaceOpen(replacementRow.hidden === true);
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
    const invalid = !!query.search && !query.valid;
    find.setAttribute('aria-invalid', String(invalid));
    find.title = invalid ? '无效的正则表达式' : '';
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
    const label = open ? '隐藏替换' : '显示替换';
    replaceToggle.title = label;
    replaceToggle.setAttribute('aria-label', label);
  }

  function setCount(index: number, total: number, capped = false) {
    count.value = query.search && !query.valid ? '—' : `${index}/${total}${capped ? '+' : ''}`;
    previous.disabled = next.disabled = replaceOne.disabled = replaceAll.disabled = total === 0;
    if (select) select.disabled = total === 0;
  }

  find.oninput = replacement.oninput = () => commit();
  dom.onkeydown = (event) => {
    if (event.isComposing) return;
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
  return {
    dom,
    setQuery,
    setCount,
    setReplaceOpen,
    focus() {
      find.focus();
      find.select();
    },
  };
}
