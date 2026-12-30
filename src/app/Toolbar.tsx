import { useTranslation } from '../shared/i18n/react';
import type { MessageKey } from '../shared/i18n/messages';
import { useAppStore, type PaneIndex } from '../documents/store';
import { PDF_MAX_ZOOM, PDF_MIN_ZOOM, type DocRecord } from '../documents/model';
import type { MarkdownMode } from '../shared/types';
import { MarkdownImageButton } from '../features/markdown/MarkdownImageButton';
import { requestDocumentSearch } from '../features/search/searchRouting';

/**
 * Mode switch with icon-only buttons (user goal 2026-11-04): hover tooltips
 * via `title`, accessible labels via `aria-label`. data-testids unchanged so
 * the E2E suite keeps driving modes by id, not by text.
 */
const MD_MODES: Array<{
  mode: MarkdownMode;
  title: MessageKey;
  icon: React.ReactNode;
}> = [
  {
    mode: 'split',
    title: 'splitView',
    icon: (
      <svg
        viewBox="0 0 24 24"
        width="15"
        height="15"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        aria-hidden="true"
        focusable="false"
      >
        <rect x="2" y="3" width="20" height="18" rx="3" />
        <path d="M12 3v18" />
      </svg>
    ),
  },
  {
    mode: 'wysiwyg',
    title: 'richMode',
    icon: (
      <svg
        viewBox="0 0 24 24"
        width="15"
        height="15"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        focusable="false"
      >
        <path d="M12 20h9" />
        <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
      </svg>
    ),
  },
  {
    mode: 'read',
    title: 'readMode',
    icon: (
      <svg
        viewBox="0 0 24 24"
        width="15"
        height="15"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        focusable="false"
      >
        <path d="M2 4h6a4 4 0 0 1 4 4v12a3 3 0 0 0-3-3H2Z" />
        <path d="M22 4h-6a4 4 0 0 0-4 4v12a3 3 0 0 1 3-3h7Z" />
      </svg>
    ),
  },
  {
    mode: 'source',
    title: 'sourceMode',
    icon: (
      <svg
        viewBox="0 0 24 24"
        width="15"
        height="15"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        focusable="false"
      >
        <polyline points="8 6 3 12 8 18" />
        <polyline points="16 6 21 12 16 18" />
      </svg>
    ),
  },
];

interface ViewerButton {
  label: string;
  path: string;
  active?: boolean;
  disabled?: boolean;
  run(): void;
}

const ZOOM_OUT = 'M10 4a6 6 0 1 0 0 12 6 6 0 0 0 0-12Zm4.5 10.5L21 21M7.5 10h5';
const ZOOM_IN = `${ZOOM_OUT}M10 7.5v5`;

function ViewerControls({
  children,
  label,
  buttons,
}: {
  label: string;
  buttons: ViewerButton[];
  children?: React.ReactNode;
}): React.ReactElement {
  return (
    <div className="mode-switch" role="toolbar" aria-label={label}>
      {children}
      {buttons.map(({ label, path, active, disabled, run }) => (
        <button
          key={label}
          type="button"
          className={active ? 'icon-button active' : 'icon-button'}
          aria-label={label}
          title={label}
          aria-pressed={active}
          disabled={disabled}
          onClick={run}
        >
          <ToolbarIcon path={path} />
        </button>
      ))}
    </div>
  );
}

function ToolbarIcon({ path }: { path: string }): React.ReactElement {
  return (
    <svg
      viewBox="0 0 24 24"
      width="15"
      height="15"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={path} />
    </svg>
  );
}

const JSON_MODES = [
  {
    mode: 'raw',
    label: 'rawView',
    path: 'M9 3H8a2 2 0 0 0-2 2v4a3 3 0 0 1-3 3 3 3 0 0 1 3 3v4a2 2 0 0 0 2 2h1m6-18h1a2 2 0 0 1 2 2v4a3 3 0 0 0 3 3 3 3 0 0 0-3 3v4a2 2 0 0 1-2 2h-1',
  },
  {
    mode: 'visual',
    label: 'formView',
    path: 'M3 4h6v6H3zM12 4h9v6h-9zM3 14h6v6H3zM12 14h9v6h-9zM15 17h3',
  },
] as const;

function SearchButton(): React.ReactElement {
  const t = useTranslation();
  return (
    <button
      type="button"
      className="icon-button"
      aria-label={t('searchDocument')}
      title={t('searchDocumentShortcut')}
      onClick={(event) => {
        const pane = event.currentTarget.closest<HTMLElement>('.document-pane');
        requestDocumentSearch(false, undefined, pane);
      }}
    >
      <svg
        viewBox="0 0 24 24"
        width="15"
        height="15"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        aria-hidden="true"
      >
        <path d="M10 4a6 6 0 1 0 0 12 6 6 0 0 0 0-12Zm4.5 10.5L21 21" />
      </svg>
    </button>
  );
}

export function Toolbar({
  doc: providedDoc,
}: {
  doc?: DocRecord | null;
  paneIndex?: PaneIndex;
} = {}): React.ReactElement | null {
  const t = useTranslation();
  const docs = useAppStore((s) => s.docs);
  const activeId = useAppStore((s) => s.activeId);
  const setMode = useAppStore((s) => s.setMode);
  const setJsonMode = useAppStore((s) => s.setJsonMode);
  const formatJson = useAppStore((s) => s.formatJson);
  const restoreJsonFormat = useAppStore((s) => s.restoreJsonFormat);
  const setZoom = useAppStore((s) => s.setZoom);
  const zoomBy = useAppStore((s) => s.zoomBy);
  const toggleMarkdownOutline = useAppStore((s) => s.toggleMarkdownOutline);
  const vimMode = useAppStore((s) => s.prefs.vimMode);
  const updatePrefs = useAppStore((s) => s.updatePrefs);
  const openMarkdownPrint = useAppStore((s) => s.openMarkdownPrint);
  const togglePdfNavigation = useAppStore((s) => s.togglePdfNavigation);
  const doc =
    providedDoc !== undefined ? providedDoc : (docs.find((d) => d.id === activeId) ?? null);
  if (!doc) return null;

  if (doc.kind === 'markdown' && !doc.paged) {
    return (
      <div className="mode-switch" data-testid="mode-switch">
        {MD_MODES.map(({ mode, title, icon }) => (
          <button
            key={mode}
            type="button"
            className={doc.mode === mode ? 'icon-button active' : 'icon-button'}
            aria-pressed={doc.mode === mode}
            aria-label={t(title)}
            title={t(title)}
            data-testid={`mode-${mode}`}
            data-mode={mode}
            onClick={() => {
              const res = setMode(doc.id, mode);
              void res;
            }}
          >
            {icon}
          </button>
        ))}
        <span className="toolbar-divider" aria-hidden="true" />
        <SearchButton />
        {doc.mode !== 'read' ? <MarkdownImageButton key={doc.id} doc={doc} /> : null}
        {doc.mode !== 'wysiwyg' ? (
          <button
            type="button"
            className={doc.markdownOutlineOpen ? 'icon-button active' : 'icon-button'}
            aria-label={t('markdownOutline')}
            aria-expanded={!!doc.markdownOutlineOpen}
            aria-controls={doc.markdownOutlineOpen ? `markdown-outline-${doc.id}` : undefined}
            title={t('markdownOutline')}
            onClick={() => toggleMarkdownOutline(doc.id)}
          >
            <ToolbarIcon path="M4 5h3m3 0h10M7 12h3m3 0h7M10 19h3m3 0h4" />
          </button>
        ) : null}
        {doc.mode === 'source' && (
          <button
            type="button"
            className={vimMode ? 'icon-button active' : 'icon-button'}
            aria-pressed={vimMode}
            aria-label={t('vimMode')}
            title={t('vimMode')}
            data-testid="vim-toggle"
            onClick={(event) => {
              updatePrefs({ vimMode: !vimMode });
              event.currentTarget
                .closest('.document-pane')
                ?.querySelector<HTMLElement>('.mivark-source-editor .cm-content')
                ?.focus();
            }}
          >
            <svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" aria-hidden="true">
              <path d="M24 11.986h-.027l-4.318-4.318 4.303-4.414V1.461l-.649-.648h-8.198l-.66.605v1.045L12.015.027V0L12 .014 11.986 0v.027l-1.29 1.291-.538-.539H2.035l-.638.692v1.885l.616.616h.72v5.31L.027 11.987H0L.014 12 0 12.014h.027l2.706 2.706v6.467l.907.523h2.322l1.857-1.904 4.166 4.166V24l.015-.014.014.014v-.028l2.51-2.509h.485c.111 0 .211-.07.25-.179l.146-.426c.028-.084.012-.172-.037-.239l1.462-1.462-.612 1.962c-.043.141.036.289.177.332.025.008.052.012.078.012h1.824c.106-.001.201-.064.243-.163l.165-.394c.025-.065.024-.138-.004-.203-.027-.065-.08-.116-.146-.142-.029-.012-.062-.019-.097-.02h-.075l.84-2.644h1.232l-1.016 3.221c-.043.141.036.289.176.332.025.008.052.012.079.012h2.002c.11 0 .207-.066.248-.17l.164-.428c.051-.138-.021-.29-.158-.341-.029-.011-.06-.017-.091-.017h-.145l1.131-3.673c.027-.082.012-.173-.039-.24l-.375-.504-.003-.005c-.051-.064-.127-.102-.209-.102h-1.436c-.071 0-.141.03-.19.081l-.4.439h-.624l-.042-.046 4.445-4.445H24L23.986 12l.014-.014zM9.838 21.139l1.579-4.509h-.501l.297-.304h1.659l-1.563 4.555h.623l-.079.258H9.838zm3.695-7.516l.15.151-.269.922-.225.226h-.969l-.181-.181.311-.871.288-.247h.895zM5.59 20.829H3.877l-.262-.15V3.091H2.379l-.1-.1V1.815l.143-.154h7.371l.213.214v1.108l-.142.173H8.785v8.688l8.807-8.688h-2.086l-.175-.188V1.805l.121-.111h7.49l.132.133v1.07L12.979 13.25h-.373c-.015-.001-.028 0-.042.001l-.02.003c-.045.01-.086.03-.119.06l-.343.295-.004.003c-.033.031-.059.069-.073.111l-.296.83-6.119 6.276zm14.768-3.952l.474-.519h1.334l.309.415-1.265 4.107h.493l-.08.209H19.84l1.124-3.564h-2.015l-1.077 3.391h.424l-.073.174h-1.605l1.107-3.548h-2.096l-1.062 3.339h.436l-.072.209H13.27l1.514-4.46H14.198l.091-.271h1.65l.519.537h.906l.491-.554h1.061l.489.535h.953z" />
            </svg>
          </button>
        )}
        <button
          type="button"
          className="icon-button"
          title={t('printMarkdown')}
          aria-label={t('printMarkdown')}
          data-testid="markdown-print"
          onClick={() => openMarkdownPrint(doc.id)}
        >
          <ToolbarIcon path="M6 8V3h12v5M6 17H3V8h18v9h-3M6 14h12v7H6zM17 11h1" />
        </button>
      </div>
    );
  }

  if (doc.kind === 'json' && !doc.paged) {
    const formatted = doc.canonicalText === doc.jsonFormatBackup?.formatted;
    return (
      <div className="mode-switch" data-testid="json-mode-switch">
        {JSON_MODES.map(({ mode, label, path }) => (
          <button
            key={mode}
            type="button"
            className={doc.jsonMode === mode ? 'icon-button active' : 'icon-button'}
            aria-pressed={doc.jsonMode === mode}
            aria-label={t(label)}
            title={t(label)}
            data-testid={`json-mode-${mode}`}
            onClick={() => setJsonMode(doc.id, mode)}
          >
            <ToolbarIcon path={path} />
          </button>
        ))}
        <span className="toolbar-divider" aria-hidden="true" />
        {doc.jsonMode === 'raw' ? (
          <>
            <button
              type="button"
              className={`icon-button json-format-command${formatted ? ' active' : ''}`}
              aria-label={t('format')}
              title={t('format')}
              onClick={() => void formatJson(doc.id)}
            >
              <ToolbarIcon path="M3 5h18M8 10h13M8 15h13M3 20h18M3 11l2 2-2 2" />
            </button>
            <button
              type="button"
              className="icon-button json-format-command"
              aria-label={t('undoFormatting')}
              title={t('undoFormatting')}
              disabled={!formatted}
              onClick={() => restoreJsonFormat(doc.id)}
            >
              <ToolbarIcon path="M9 6H3v6M3.5 11a9 9 0 1 1 2.1 6.9" />
            </button>
            <span className="toolbar-divider" aria-hidden="true" />
          </>
        ) : null}
        <SearchButton />
      </div>
    );
  }

  if (doc.paged || doc.kind === 'text') {
    return (
      <div className="mode-switch">
        <SearchButton />
      </div>
    );
  }

  if (doc.kind === 'image' || doc.kind === 'pdf') {
    const image = doc.kind === 'image';
    const buttons: ViewerButton[] = image
      ? [
          {
            label: t('fitWindow'),
            path: 'M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5M8 8h8v8H8z',
            active: doc.fitToWindow,
            run: () => setZoom(doc.id, 1, true),
          },
          {
            label: t('actualSize'),
            path: 'M3 5h18v14H3zM9 10l2-1v6m4-6h2m-2 6h2',
            active: !doc.fitToWindow && doc.zoom === 1,
            run: () => setZoom(doc.id, 1, false),
          },
        ]
      : [
          {
            label: t('togglePdfNavigation'),
            path: 'M2 4h20v16H2zM9 4v16M5 8h1m-1 4h1m-1 4h1',
            active: doc.pdfNavigationOpen,
            run: () => togglePdfNavigation(doc.id),
          },
        ];
    buttons.push(
      {
        label: t('zoomOut'),
        path: ZOOM_OUT,
        disabled: doc.zoom <= (image ? 0.05 : PDF_MIN_ZOOM),
        run: () => zoomBy(doc.id, 1 / 1.25),
      },
      {
        label: t('zoomIn'),
        path: ZOOM_IN,
        disabled: doc.zoom >= (image ? 8 : PDF_MAX_ZOOM),
        run: () => zoomBy(doc.id, 1.25),
      },
    );
    return (
      <ViewerControls label={image ? t('imageControls') : t('pdfControls')} buttons={buttons}>
        {image ? null : <SearchButton />}
      </ViewerControls>
    );
  }

  return null;
}
