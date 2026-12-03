import { useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';

function cycleFocus(event: KeyboardEvent<HTMLDialogElement>) {
  if (
    event.key !== 'Tab' ||
    event.defaultPrevented ||
    event.nativeEvent.isComposing ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey
  )
    return;
  // Native modals make the background inert, but both desktop engines can
  // send focus to window chrome at the ends of the dialog's tab order.
  const controls = [
    ...event.currentTarget.querySelectorAll<HTMLElement>(
      'button, input, select, textarea, a[href], [tabindex]',
    ),
  ].filter(
    (control) =>
      control.tabIndex >= 0 &&
      !control.matches(':disabled') &&
      control.getClientRects().length > 0 &&
      getComputedStyle(control).visibility === 'visible',
  );
  const step = event.shiftKey ? -1 : 1;
  const active = controls.findIndex((control) => control === document.activeElement);
  const start = active < 0 && event.shiftKey ? 0 : active;
  const next = controls[(start + step + controls.length) % controls.length];
  event.preventDefault();
  next?.focus();
}

function preserveEditableSelection(invoker: Element | null): (() => void) | undefined {
  if (!(invoker instanceof HTMLElement) || !invoker.isContentEditable) return;
  const selection = document.getSelection();
  if (!selection) return;
  const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
  if (!anchorNode || !focusNode || !invoker.contains(anchorNode) || !invoker.contains(focusNode))
    return;

  // Chromium may restore focus before restoring the editor's selection.
  // Restore the original direction as well as the endpoints before the next key.
  const valid = (node: Node, offset: number) =>
    invoker.contains(node) &&
    offset <= (node instanceof CharacterData ? node.length : node.childNodes.length);
  return () => {
    if (
      document.activeElement === invoker &&
      valid(anchorNode, anchorOffset) &&
      valid(focusNode, focusOffset)
    ) {
      selection.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset);
    }
  };
}

export function Dialog({
  children,
  className = 'modal',
  testId,
  labelledBy,
  describedBy,
  dismiss,
}: {
  children: ReactNode;
  className?: string;
  testId?: string;
  labelledBy: string;
  describedBy?: string;
  dismiss(): void;
}): React.ReactElement {
  const ref = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const dialog = ref.current!;
    // Set the native attribute before showModal runs its focusing steps.
    dialog.querySelector('[data-dialog-autofocus]')?.setAttribute('autofocus', '');
    const restoreSelection = preserveEditableSelection(document.activeElement);
    dialog.showModal();
    return () => {
      dialog.close();
      restoreSelection?.();
    };
  }, []);

  return (
    <dialog
      ref={ref}
      className={className}
      data-testid={testId}
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      onKeyDown={cycleFocus}
      onCancel={(event) => {
        // The store owns which dialog is shown, including transitions back to a prior prompt.
        event.preventDefault();
        dismiss();
      }}
    >
      {children}
    </dialog>
  );
}
