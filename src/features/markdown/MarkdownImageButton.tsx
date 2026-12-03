import { useState } from 'react';
import { getImageInserter } from '../../documents/editorRegistry';
import type { DocRecord } from '../../documents/model';
import { useAppStore } from '../../documents/store';
import { describeFileError } from '../../shared/errors';
import { t } from '../../shared/i18n/locale';
import { useTranslation } from '../../shared/i18n/react';
import { invoke } from '../../shared/ipc';
import { isFileError } from '../../shared/types';

export function MarkdownImageButton({ doc }: { doc: DocRecord }): React.ReactElement {
  const [busy, setBusy] = useState(false);
  const label = useTranslation()('insertRelativeImage');

  const importImage = async () => {
    const pushToast = useAppStore.getState().pushToast;
    const documentPath = doc.file?.path;
    if (!documentPath || documentPath.startsWith('virtual:')) {
      pushToast(t('saveBeforeImageImport'));
      return;
    }
    const insert = getImageInserter(doc.id);
    const currentEditor = () => {
      const { docs, activeId } = useAppStore.getState();
      const current = docs.find(({ id }) => id === doc.id);
      return (
        insert &&
        activeId === doc.id &&
        current?.generation === doc.generation &&
        current.file?.path === documentPath &&
        current.assetRootRevision === doc.assetRootRevision &&
        getImageInserter(doc.id) === insert
      );
    };
    if (!currentEditor()) {
      pushToast(t('imageEditorLoading'));
      return;
    }
    setBusy(true);
    let copied: string | undefined;
    try {
      const sourcePath = await invoke('pick_markdown_image');
      if (!sourcePath) return;
      if (!currentEditor()) {
        pushToast(t('imageImportTargetChanged'));
        return;
      }
      copied = await invoke('import_markdown_image', {
        documentId: doc.id,
        documentPath,
        sourcePath,
      });
      const reference = copied
        .split('/')
        .map((part) =>
          encodeURIComponent(part).replace(
            /[!'()*]/g,
            (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase(),
          ),
        )
        .join('/');
      const alt = copied.slice(copied.lastIndexOf('/') + 1, copied.lastIndexOf('.'));
      if (currentEditor() && insert?.(reference, alt)) return;
      pushToast(t('imageCopiedWithoutLink', { path: copied }));
    } catch (error) {
      const reason = isFileError(error) ? describeFileError(error) : String(error);
      pushToast(
        copied ? t('imageCopiedWithoutLink', { path: copied }) : t('imageImportFailed', { reason }),
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <button
      className="icon-button"
      type="button"
      aria-label={label}
      title={label}
      disabled={busy}
      onClick={() => void importImage()}
    >
      <svg
        width="15"
        height="15"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <rect x="3" y="4" width="18" height="16" rx="2" />
        <circle cx="9" cy="9" r="1.5" />
        <path d="m3 17 5-4 3 3 4-5 6 6" />
      </svg>
    </button>
  );
}
