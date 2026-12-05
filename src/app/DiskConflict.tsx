import { lazy, Suspense, useId, useMemo, useState } from 'react';
import { isDirty, isTextDocument, normalizeToLf, type DocRecord } from '../documents/model';
import { useAppStore, type ModalState } from '../documents/store';
import { describeFileError } from '../shared/errors';
import { useTranslation } from '../shared/i18n/react';
import { Dialog } from './Dialog';

const DiskComparison = lazy(() => import('./DiskComparison'));

export function DiskChangeBanner({ doc }: { doc: DocRecord | null }): React.ReactElement | null {
  const t = useTranslation();
  const review = useAppStore((state) => state.reviewDiskChange);
  const change = doc?.externalChanged;
  if (!doc || !change) return null;
  const canReview = isTextDocument(doc) && !doc.paged && isDirty(doc);
  const message =
    change.kind === 'missing'
      ? t('diskConflictMissing')
      : change.kind === 'unavailable'
        ? t('diskConflictUnreadable')
        : t('diskConflictChanged');
  return (
    <div className="disk-change-banner">
      <span role="status">
        {message}
        {canReview ? ' ' + t('diskConflictDraftKept') : ''}
      </span>
      {canReview ? (
        <button
          type="button"
          onClick={(event) => {
            // WebKit mouse clicks do not focus buttons. Give the native
            // dialog an invoker to restore focus to when dismissed.
            event.currentTarget.focus();
            review(doc.id);
          }}
        >
          {t('diskConflictReview')}
        </button>
      ) : null}
    </div>
  );
}

function firstChangedLine(local: string, disk: string): number | null {
  if (local === disk) return null;
  let line = 1;
  const length = Math.min(local.length, disk.length);
  for (let index = 0; index < length && local[index] === disk[index]; index++) {
    if (local[index] === '\n') line++;
  }
  return line;
}

export function DiskConflict({ modal, doc }: { modal: ModalState; doc?: DocRecord }) {
  const t = useTranslation();
  const heading = useId();
  const description = useId();
  const [busy, setBusy] = useState(false);
  const resolve = useAppStore((state) => state.resolveDiskChange);
  const cancel = useAppStore((state) => state.resolveModal);
  const change = doc?.externalChanged;
  const disk = change?.kind === 'changed' ? change.disk : null;
  const localText = doc?.canonicalText ?? '';
  const diskText = useMemo(
    () => (typeof disk?.text === 'string' ? normalizeToLf(disk.text) : null),
    [disk],
  );
  const line = useMemo(
    () => (diskText === null ? null : firstChangedLine(localText, diskText)),
    [localText, diskText],
  );
  const canOverwrite = diskText !== null && disk?.kind === doc?.kind;
  const message =
    change?.kind === 'missing'
      ? t('diskConflictMissing')
      : change?.kind === 'unavailable'
        ? typeof change.error === 'object'
          ? describeFileError(change.error)
          : (change.error ?? t('diskConflictRetargeted'))
        : !change
          ? t('diskConflictRestored')
          : diskText === null
            ? t('diskConflictTooLarge')
            : line === null
              ? t('diskConflictSameText')
              : t('diskConflictFirstLine', { line });

  async function choose(action: Parameters<typeof resolve>[0]) {
    if (busy || !change) return;
    setBusy(true);
    try {
      await resolve(action, change);
    } finally {
      setBusy(false);
    }
  }

  function dismiss() {
    if (busy) return;
    void cancel('cancel');
  }

  return (
    <Dialog
      className="modal disk-conflict"
      labelledBy={heading}
      describedBy={description}
      testId="modal-conflict"
      dismiss={dismiss}
    >
      <h1 id={heading}>
        {t('diskConflictTitle', { name: doc?.file?.displayName ?? t('untitled') })}
      </h1>
      <p id={description}>{message}</p>
      {diskText !== null ? (
        <Suspense fallback={<p role="status">{t('loading')}</p>}>
          <DiskComparison localText={localText} diskText={diskText} />
        </Suspense>
      ) : (
        <div className="disk-conflict-versions">
          <label>
            {t('diskConflictLocalVersion')}
            <textarea readOnly value={localText} spellCheck={false} wrap="off" />
          </label>
          <div className="disk-conflict-version">
            {t('diskConflictDiskVersion')}
            <span className="disk-conflict-empty">{t('diskConflictNoText')}</span>
          </div>
        </div>
      )}
      {modal.message ? (
        <p className="disk-conflict-message" role="status">
          {t(modal.message)}
        </p>
      ) : null}
      <div className="modal-actions">
        {change && !canOverwrite ? (
          <button
            type="button"
            className="btn-primary"
            aria-disabled={busy}
            onClick={() => void choose('save-as')}
          >
            {t('diskConflictSaveCopy')}
          </button>
        ) : null}
        {canOverwrite ? (
          <button
            type="button"
            className="btn-danger"
            aria-disabled={busy}
            onClick={() => void choose('overwrite')}
          >
            {t('diskConflictOverwrite')}
          </button>
        ) : null}
        {change?.kind === 'changed' || change?.kind === 'missing' ? (
          <button
            type="button"
            className="btn-danger"
            aria-disabled={busy}
            onClick={() => void choose('discard')}
          >
            {t(change.kind === 'missing' ? 'discardAndClose' : 'diskConflictDiscardReload')}
          </button>
        ) : null}
        {change?.kind === 'unavailable' ? (
          <button type="button" aria-disabled={busy} onClick={() => void choose('retry')}>
            {t('diskConflictReadRetry')}
          </button>
        ) : null}
        <button data-dialog-autofocus type="button" aria-disabled={busy} onClick={dismiss}>
          {t('diskConflictReturn')}
        </button>
      </div>
    </Dialog>
  );
}
