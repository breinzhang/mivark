import { useEffect, useId, useRef, useState } from 'react';
import { describeFileError } from '../shared/errors';
import { absolutePath, isPathWithin, parentPath, pathName } from '../shared/fileActions';
import { useTranslation } from '../shared/i18n/react';
import { invoke } from '../shared/ipc';
import { isFileError, type DirListing } from '../shared/types';
import { Dialog } from './Dialog';

export function MoveDestination({
  root,
  source,
  cancel,
  move,
}: {
  root: string;
  source: string;
  cancel(): void;
  move(directory: string): void;
}): React.ReactElement {
  const t = useTranslation();
  const title = useId();
  const location = useRef<HTMLParagraphElement>(null);
  const [directory, setDirectory] = useState(root);
  const [attempt, retry] = useState(0);
  const [result, setResult] = useState<{
    path: string;
    attempt: number;
    listing?: DirListing;
    error?: string;
  }>();

  useEffect(() => {
    let cancelled = false;
    void invoke('list_directory', { path: directory }).then(
      (listing) => {
        if (!cancelled) setResult({ path: directory, attempt, listing });
      },
      (error: unknown) => {
        if (!cancelled) {
          setResult({
            path: directory,
            attempt,
            error: isFileError(error) ? describeFileError(error) : String(error),
          });
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [directory, attempt]);

  const current = result?.path === directory && result.attempt === attempt ? result : null;
  const folders = current?.listing?.entries.filter(
    (entry) => entry.isDir && !isPathWithin(entry.path, source),
  );
  const up = directory === root ? null : parentPath(directory);
  const navigate = (path: string) => {
    location.current?.focus();
    setDirectory(path);
  };

  return (
    <Dialog labelledBy={title} dismiss={cancel}>
      <h1 id={title}>{t('moveEntryTo', { name: pathName(source) })}</h1>
      <p ref={location} tabIndex={-1} className="modal-path" aria-live="polite">
        {absolutePath(directory)}
      </p>
      <div className="move-destinations">
        {up ? (
          <button type="button" onClick={() => navigate(up)}>
            {t('parentFolder')}
          </button>
        ) : null}
        {folders?.map((folder) => (
          <button type="button" key={folder.path} onClick={() => navigate(folder.path)}>
            {folder.name}
          </button>
        ))}
        {current?.listing?.truncated ? <p>{t('explorerLimit')}</p> : null}
        {!current ? <p role="status">{t('loading')}</p> : null}
        {current?.error !== undefined ? (
          <>
            <p role="alert">{current.error}</p>
            <button type="button" onClick={() => retry(attempt + 1)}>
              {t('retry')}
            </button>
          </>
        ) : null}
      </div>
      <div className="modal-actions">
        <button
          type="button"
          className="btn-primary"
          disabled={!current?.listing || directory === parentPath(source)}
          onClick={() => move(directory)}
        >
          {t('moveHere')}
        </button>
        <button type="button" onClick={cancel} data-dialog-autofocus>
          {t('cancel')}
        </button>
      </div>
    </Dialog>
  );
}
