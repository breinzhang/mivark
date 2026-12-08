export type EditCommand = 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'selectAll';

export function runEditCommand(command: EditCommand, selectedText = ''): void {
  try {
    if (document.execCommand?.(command)) return;
  } catch {
    // WebViews can reject programmatic clipboard commands.
  }
  if (command === 'copy' && selectedText) {
    void navigator.clipboard?.writeText(selectedText).catch(() => undefined);
  } else if (command === 'paste') {
    const target = document.activeElement;
    void navigator.clipboard
      ?.readText()
      .then((text) => {
        if (text && document.activeElement === target) {
          document.execCommand?.('insertText', false, text);
        }
      })
      .catch(() => undefined);
  }
}
