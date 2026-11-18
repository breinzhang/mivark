import { useEffect, useId, useState } from 'react';
import { invoke } from '../shared/ipc';
import { isFileError, type DirEntry, type DirListing } from '../shared/types';
import { describeFileError } from '../shared/errors';
import { useAppStore } from '../documents/store';

const KIND_GLYPH: Record<string, string> = { markdown: 'M↓', json: '{}', image: '▧' };

function FolderIcon(): React.ReactElement {
  return (
    <svg
      aria-hidden="true"
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
    >
      <path d="M3 7V4h6l2 3h10v13H3Z" />
    </svg>
  );
}

function Folder({ entry, depth }: { entry: DirEntry; depth: number }): React.ReactElement {
  const groupId = useId();
  const [open, setOpen] = useState(false);
  const [visited, setVisited] = useState(false);
  const expand = (value: boolean) => {
    setOpen(value);
    if (value) setVisited(true);
  };
  return (
    <div role="none">
      <div
        className="explorer-row"
        style={{ paddingLeft: depth * 14 + 8 }}
        onClick={() => expand(!open)}
        role="treeitem"
        aria-label={entry.name}
        aria-level={depth + 1}
        aria-expanded={open}
        aria-owns={visited ? groupId : undefined}
        tabIndex={0}
        title={entry.path}
        onKeyDown={(event) => {
          if (['Enter', ' ', 'ArrowRight', 'ArrowLeft'].includes(event.key)) {
            event.preventDefault();
            expand(event.key === 'ArrowRight' ? true : event.key === 'ArrowLeft' ? false : !open);
          }
        }}
      >
        <span className="explorer-caret" aria-hidden="true">
          {open ? '▾' : '▸'}
        </span>
        <FolderIcon />
        <span className="explorer-name">{entry.name}</span>
      </div>
      {visited ? (
        <div id={groupId} role="group" aria-label={entry.name} hidden={!open}>
          <DirectoryListing path={entry.path} depth={depth + 1} />
        </div>
      ) : null}
    </div>
  );
}

function FileEntry({ entry, depth }: { entry: DirEntry; depth: number }): React.ReactElement {
  const doc = useAppStore((s) => s.docs.find((d) => d.file?.path === entry.path));
  const activeId = useAppStore((s) => s.activeId);
  const open = useAppStore((s) => s.openFromExplorer);
  return (
    <div
      className={`explorer-row file ${doc?.id === activeId ? 'active' : ''} ${doc?.preview ? 'preview' : ''}`}
      style={{ paddingLeft: depth * 14 + 8 }}
      role="treeitem"
      tabIndex={0}
      aria-level={depth + 1}
      aria-selected={doc?.id === activeId}
      title={`${entry.path}\n单击预览，双击打开`}
      onClick={() => void open(entry.path, false)}
      onDoubleClick={() => void open(entry.path, true)}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          void open(entry.path, event.key === 'Enter');
        }
      }}
    >
      <span className="explorer-kind" aria-hidden="true">
        {KIND_GLYPH[entry.fileKind ?? ''] ?? '·'}
      </span>
      <span className="explorer-name">{entry.name}</span>
    </div>
  );
}

/** Each listing owns its request, so folder changes/unmounts cannot apply stale results. */
function DirectoryListing({ path, depth }: { path: string; depth: number }): React.ReactElement {
  const [listing, setListing] = useState<DirListing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    void invoke('list_directory', { path })
      .then((result) => {
        if (!cancelled) setListing(result);
      })
      .catch((reason: unknown) => {
        if (!cancelled) setError(isFileError(reason) ? describeFileError(reason) : String(reason));
      });
    return () => {
      cancelled = true;
    };
  }, [path, attempt]);

  if (error) {
    return (
      <div className="explorer-message explorer-error" role="alert">
        <strong>无法读取文件夹</strong>
        <span>{error}</span>
        <button
          type="button"
          onClick={() => {
            setError(null);
            setAttempt((value) => value + 1);
          }}
        >
          重试
        </button>
      </div>
    );
  }
  if (!listing)
    return (
      <div className="explorer-message muted" role="status">
        加载中…
      </div>
    );
  const entries = listing.entries.filter((entry) => entry.isDir || entry.fileKind !== null);
  return (
    <>
      {entries.map((entry) =>
        entry.isDir ? (
          <Folder key={entry.path} entry={entry} depth={depth} />
        ) : (
          <FileEntry key={entry.path} entry={entry} depth={depth} />
        ),
      )}
      {!entries.length ? (
        <div className="explorer-message muted" role="status">
          <span>没有可显示的文件</span>
          {depth === 0 ? <small>支持 Markdown、JSON 和图片。</small> : null}
        </div>
      ) : null}
      {listing.truncated ? <div className="explorer-message muted">仅显示前 2000 项。</div> : null}
    </>
  );
}

export default function Explorer(): React.ReactElement | null {
  const workspaceDir = useAppStore((s) => s.workspaceDir);
  const closeFolder = useAppStore((s) => s.closeFolder);
  if (!workspaceDir) return null;
  const dirName = workspaceDir.split(/[\\/]/).filter(Boolean).pop() ?? workspaceDir;
  return (
    <aside className="explorer" data-testid="explorer" aria-label="文件浏览器">
      <div className="explorer-header">
        <FolderIcon />
        <span className="explorer-title" title={workspaceDir}>
          {dirName}
        </span>
        <button
          type="button"
          className="explorer-close"
          aria-label="关闭文件夹"
          title="关闭文件夹"
          onClick={closeFolder}
        >
          ×
        </button>
      </div>
      <div className="explorer-body" role="tree" aria-label={dirName}>
        <DirectoryListing path={workspaceDir} depth={0} />
      </div>
    </aside>
  );
}
