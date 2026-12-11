import { useState } from 'react';
import { requestDocumentSearch } from '../features/search/searchRouting';
import { useTranslation } from '../shared/i18n/react';
import { ContextMenu, type MenuItem } from './ContextMenu';
import { runEditCommand } from './editCommands';

const DOCUMENT_TEXT = '.reader, .pdf-pages, .json-visual-scroll';
const TEXT_CONTROL = 'textarea, input:not([type]), input[type="text"], input[type="search"]';

export function useDocumentContextMenu(searchable: boolean) {
  const t = useTranslation();
  const [menu, setMenu] = useState<{
    target: { x: number; y: number };
    focus: HTMLElement;
    items: MenuItem[];
  } | null>(null);

  function open(event: React.MouseEvent<HTMLDivElement> | React.KeyboardEvent<HTMLDivElement>) {
    const view = event.currentTarget;
    const element = event.target;
    if (event.defaultPrevented || !(element instanceof Element) || !view.contains(element)) return;

    const control = element.closest<HTMLInputElement | HTMLTextAreaElement>(TEXT_CONTROL);
    const editor = element.closest<HTMLElement>('.cm-editor, [contenteditable="true"]');
    const editorContent = editor?.matches('.cm-editor')
      ? editor.querySelector<HTMLElement>('.cm-content')
      : editor;
    const textRoot =
      control ??
      editorContent ??
      element.closest<HTMLElement>(DOCUMENT_TEXT) ??
      element.closest('.reader-scroll')?.querySelector<HTMLElement>('.reader');
    const focus =
      control ??
      editorContent ??
      element.closest<HTMLElement>('button, a[href], [tabindex]') ??
      view;
    const editable = control
      ? !control.readOnly && !control.disabled
      : editorContent?.isContentEditable;
    const selection = document.getSelection();
    const selectionRoot = textRoot ?? view;
    const selectedText = control
      ? control.value.slice(control.selectionStart ?? 0, control.selectionEnd ?? 0)
      : selectionRoot.contains(selection?.anchorNode ?? null) &&
          selectionRoot.contains(selection?.focusNode ?? null)
        ? (selection?.toString() ?? '')
        : '';
    const items: MenuItem[] = [];
    if (editable) {
      items.push({ label: t('cut'), disabled: !selectedText, run: () => runEditCommand('cut') });
    }
    if (textRoot || selectedText) {
      items.push({
        label: t('copyStandard'),
        disabled: !selectedText,
        run: () => runEditCommand('copy', selectedText),
      });
    }
    if (editable) items.push({ label: t('paste'), run: () => runEditCommand('paste') });
    if (textRoot) {
      items.push({
        label: t('selectAll'),
        run() {
          if (control) control.select();
          else if (editorContent) runEditCommand('selectAll');
          else document.getSelection()?.selectAllChildren(textRoot);
        },
      });
    }
    if (searchable) {
      items.push({
        label: t('searchDocument'),
        separatorBefore: true,
        run: () =>
          requestDocumentSearch(false, undefined, view.closest<HTMLElement>('.document-pane')),
      });
    }
    if (!items.length) return;

    const bounds = element.getBoundingClientRect();
    const target =
      'clientX' in event
        ? { x: event.clientX, y: event.clientY }
        : { x: bounds.left, y: bounds.bottom };
    event.preventDefault();
    setMenu({ target, focus, items });
  }

  return {
    onContextMenu: open,
    onKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
      if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) open(event);
    },
    contextMenu: menu ? (
      <ContextMenu
        target={menu.target}
        label={t('documentContextMenu')}
        items={menu.items}
        close={(restoreFocus) => {
          setMenu(null);
          if (restoreFocus) menu.focus.focus({ preventScroll: true });
        }}
      />
    ) : null,
  };
}
