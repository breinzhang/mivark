import { useAppStore } from '../documents/store';
import { useTranslation } from '../shared/i18n/react';
import { updateSourceLabels } from './UpdateSettings';

function DownloadIcon(): React.ReactElement {
  return (
    <svg
      className="status-update-icon"
      viewBox="0 0 16 16"
      width="13"
      height="13"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 2.5v7.5" />
      <path d="m4.75 7.25 3.25 3.25 3.25-3.25" />
      <path d="M3 13.25h10" />
    </svg>
  );
}

function UpdateArrowIcon(): React.ReactElement {
  return (
    <svg
      className="status-update-icon"
      viewBox="0 0 16 16"
      width="13"
      height="13"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 13V3.5" />
      <path d="m4.5 6.75 3.5-3.5 3.5 3.5" />
    </svg>
  );
}

function SpinnerIcon(): React.ReactElement {
  return (
    <svg
      className="status-update-icon status-update-spinner"
      viewBox="0 0 16 16"
      width="13"
      height="13"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M8 2.25a5.75 5.75 0 1 1-4.95 2.83" />
    </svg>
  );
}

export function UpdateStatus(): React.ReactElement {
  const t = useTranslation();
  const appUpdate = useAppStore((s) => s.appUpdate);
  const installUpdate = useAppStore((s) => s.installUpdate);

  const { status, version, percent, candidateId } = appUpdate;
  const candidate = version && typeof candidateId === 'number' ? { version, candidateId } : null;
  const source = appUpdate.source ? t(updateSourceLabels[appUpdate.source]) : null;
  const sourceDescription = source
    ? t(appUpdate.fallback ? 'updateFallback' : 'updateUsingSource', { source })
    : null;
  const announcement =
    status === 'ready'
      ? version
        ? t('updateReadyAnnounce', { version })
        : t('updateReadyAnnounceGeneric')
      : status === 'verifying'
        ? t('updateVerifying')
        : '';
  const clampedPercent =
    typeof percent === 'number' && Number.isFinite(percent)
      ? Math.max(0, Math.min(100, Math.round(percent)))
      : null;

  const downloadLabel = version
    ? t('updateDownloadingVersion', { version })
    : t('updateDownloading');

  const readyLabel = version ? t('updateReadyButton', { version }) : t('updateReadyButtonGeneric');

  return (
    <>
      <span
        className="sr-only"
        data-testid="update-status-announce"
        role="status"
        aria-live="polite"
      >
        {announcement}
      </span>
      {status === 'downloading' ? (
        <div
          className="status-update status-update-downloading"
          data-testid="update-downloading"
          title={sourceDescription ? downloadLabel + '\n' + sourceDescription : downloadLabel}
        >
          <DownloadIcon />
          <span className="status-update-label">{downloadLabel}</span>
          <progress
            className="status-update-progress"
            data-testid="update-progress"
            max={100}
            aria-label={t('updateProgressLabel')}
            {...(clampedPercent !== null ? { value: clampedPercent } : {})}
          />
          {clampedPercent !== null ? (
            <span className="status-update-percent" data-testid="update-percent">
              {clampedPercent}%
            </span>
          ) : null}
        </div>
      ) : null}
      {status === 'verifying' && (
        <span className="status-update" aria-hidden="true">
          <SpinnerIcon />
          <span className="status-update-label">{t('updateVerifying')}</span>
        </span>
      )}
      {status === 'ready' || status === 'installing' ? (
        <div className="status-update status-update-action">
          <button
            type="button"
            className="status-update-button"
            data-testid="update-install-button"
            disabled={status === 'installing' || !candidate}
            aria-busy={status === 'installing' || undefined}
            title={[t('updateReadyTooltip'), sourceDescription, appUpdate.notes]
              .filter(Boolean)
              .join('\n')}
            onClick={() => {
              if (candidate) void installUpdate(candidate);
            }}
          >
            {status === 'installing' ? <SpinnerIcon /> : <UpdateArrowIcon />}
            <span className="status-update-button-text">
              {status === 'installing' ? t('updateInstalling') : readyLabel}
            </span>
          </button>
        </div>
      ) : null}
    </>
  );
}
