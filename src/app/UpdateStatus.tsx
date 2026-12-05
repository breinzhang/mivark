import { useAppStore } from '../documents/store';
import { useTranslation } from '../shared/i18n/react';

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

  const { status, version, percent } = appUpdate;
  const announcement =
    status === 'ready'
      ? version
        ? t('updateReadyAnnounce', { version })
        : t('updateReadyAnnounceGeneric')
      : status === 'installing'
        ? t('updateInstalling')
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
          title={downloadLabel}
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
      {status === 'ready' || status === 'installing' ? (
        <div className="status-update status-update-action">
          <button
            type="button"
            className="status-update-button"
            data-testid="update-install-button"
            disabled={status === 'installing'}
            aria-busy={status === 'installing' || undefined}
            title={
              appUpdate.notes
                ? `${t('updateReadyTooltip')}\n${appUpdate.notes}`
                : t('updateReadyTooltip')
            }
            onClick={() => void installUpdate()}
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
