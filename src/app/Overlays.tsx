import { useEffect } from 'react';
import { version } from '../../package.json';
import { useAppStore } from '../documents/store';

export function Modals(): React.ReactElement | null {
  const modal = useAppStore((s) => s.modal);
  const docs = useAppStore((s) => s.docs);
  const resolve = useAppStore((s) => s.resolveModal);

  useEffect(() => {
    if (!modal) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') void resolve('cancel');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [modal, resolve]);

  if (!modal) return null;
  const doc = docs.find((d) => d.id === modal.docId);
  const title = doc?.file?.displayName ?? '未命名';

  return (
    <div
      className="modal-backdrop"
      data-testid={`modal-${modal.kind}`}
      role="dialog"
      aria-modal="true"
    >
      <div className="modal">
        {modal.kind === 'about' ? (
          <>
            <h2>关于 Mivark</h2>
            <p>Mivark {version}</p>
            <p>极简 Markdown / JSON / 图片桌面查看器。</p>
            <div className="modal-actions">
              <button onClick={() => void resolve('cancel')} autoFocus>
                好
              </button>
            </div>
          </>
        ) : null}
        {modal.kind === 'open-folder-window' ? (
          <>
            <h2>打开文件夹</h2>
            <p className="modal-path">{modal.targetPath}</p>
            <div className="modal-actions">
              <button onClick={() => void resolve('currentWindow')}>在当前窗口打开</button>
              <button onClick={() => void resolve('newWindow')}>在新窗口打开</button>
              <button onClick={() => void resolve('cancel')} autoFocus>
                取消
              </button>
            </div>
          </>
        ) : null}
        {modal.kind === 'confirm-folder' ? (
          <>
            <h2>切换文件夹前保存修改？</h2>
            <p>当前标签页将在切换后关闭。</p>
            <div className="modal-actions">
              <button onClick={() => void resolve('save')}>保存全部并切换</button>
              <button onClick={() => void resolve('discard')}>放弃修改并切换</button>
              <button onClick={() => void resolve('cancel')} autoFocus>
                取消
              </button>
            </div>
          </>
        ) : null}
        {modal.kind === 'confirm-close' ? (
          <>
            <h2>关闭「{title}」？</h2>
            <p>此文档有未保存的修改。</p>
            <div className="modal-actions">
              <button type="button" data-testid="modal-save" onClick={() => void resolve('save')}>
                保存并关闭
              </button>
              <button
                type="button"
                data-testid="modal-discard"
                onClick={() => void resolve('discard')}
              >
                放弃修改
              </button>
              <button
                type="button"
                data-testid="modal-cancel"
                onClick={() => void resolve('cancel')}
                autoFocus
              >
                取消
              </button>
            </div>
          </>
        ) : null}
        {modal.kind === 'conflict' ? (
          <>
            <h2>「{title}」已在磁盘上被外部修改</h2>
            <p>保存会覆盖外部改动。请选择操作:</p>
            <div className="modal-actions">
              <button
                type="button"
                data-testid="modal-reload"
                onClick={() => void resolve('reload')}
              >
                重载磁盘版本
              </button>
              <button
                type="button"
                data-testid="modal-saveas"
                onClick={() => void resolve('saveAs')}
              >
                另存为…
              </button>
              <button
                type="button"
                data-testid="modal-cancel"
                onClick={() => void resolve('cancel')}
                autoFocus
              >
                取消
              </button>
            </div>
          </>
        ) : null}
        {modal.kind === 'confirm-quit' ? (
          <>
            <h2>有未保存的修改</h2>
            <p>窗口关闭前请处理这些修改。</p>
            <div className="modal-actions">
              <button type="button" data-testid="modal-save" onClick={() => void resolve('save')}>
                保存全部并关闭
              </button>
              <button
                type="button"
                data-testid="modal-discard"
                onClick={() => void resolve('discard')}
              >
                放弃修改并关闭
              </button>
              <button
                type="button"
                data-testid="modal-cancel"
                onClick={() => void resolve('cancel')}
                autoFocus
              >
                取消
              </button>
            </div>
          </>
        ) : null}
        {modal.kind === 'overwrite' ? (
          <>
            <h2>目标文件已存在</h2>
            <p>是否覆盖 {title}？</p>
            <div className="modal-actions">
              <button
                type="button"
                data-testid="modal-overwrite"
                onClick={() => void resolve('overwrite')}
              >
                覆盖
              </button>
              <button
                type="button"
                data-testid="modal-cancel"
                onClick={() => void resolve('cancel')}
                autoFocus
              >
                取消
              </button>
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
}

export function Toasts(): React.ReactElement {
  const toasts = useAppStore((s) => s.toasts);
  const dismiss = useAppStore((s) => s.dismissToast);
  useEffect(() => {
    if (toasts.length === 0) return;
    const timers = toasts.map((t) => setTimeout(() => dismiss(t.id), 6000));
    return () => timers.forEach(clearTimeout);
  }, [toasts, dismiss]);
  return (
    <div className="toast-area" data-testid="toasts" role="status" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className="toast">
          <span>{t.text}</span>
          <button type="button" aria-label="关闭通知" onClick={() => dismiss(t.id)}>
            ×
          </button>
        </div>
      ))}
    </div>
  );
}

export function GuardBanner(): React.ReactElement | null {
  const docs = useAppStore((s) => s.docs);
  const activeId = useAppStore((s) => s.activeId);
  const doc = docs.find((d) => d.id === activeId);
  if (!doc?.guardBanner) return null;
  return (
    <div className="guard-banner" data-testid="guard-banner" role="alert">
      {doc.guardBanner}
    </div>
  );
}

export function ExternalChangeBanner(): React.ReactElement | null {
  const docs = useAppStore((s) => s.docs);
  const activeId = useAppStore((s) => s.activeId);
  const reload = useAppStore((s) => s.reload);
  const saveAs = useAppStore((s) => s.saveAs);
  const dismiss = useAppStore((s) => s.dismissExternalChange);
  const doc = docs.find((d) => d.id === activeId);
  if (!doc?.externalChanged) return null;
  const canReload = doc.kind === 'markdown' && doc.revision === doc.savedRevision;
  // Paged documents are read-only: their partial preview must never be
  // written anywhere (RR03).
  const readOnly = doc.paged === true;
  return (
    <div className="external-banner" data-testid="external-banner" role="alert">
      <span>磁盘上的文件已被外部修改。</span>
      <button
        type="button"
        disabled={!canReload || readOnly}
        title={canReload && !readOnly ? undefined : '有未保存修改,不能直接重载'}
        onClick={() => void reload(doc.id)}
      >
        重载
      </button>
      <button
        type="button"
        disabled={readOnly}
        title={readOnly ? '分页只读文档不支持另存为' : undefined}
        onClick={() => void saveAs(doc.id)}
      >
        另存为…
      </button>
      <button type="button" onClick={() => dismiss(doc.id)}>
        忽略
      </button>
    </div>
  );
}
