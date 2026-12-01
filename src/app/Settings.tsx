import { useEffect, useState } from 'react';
import { isDirty, isTextDocument } from '../documents/model';
import { useAppStore } from '../documents/store';
import { invoke } from '../shared/ipc';
import { ThemePicker } from './ThemePicker';

export function Settings(): React.ReactElement | null {
  const open = useAppStore((s) => s.settingsOpen);
  const prefs = useAppStore((s) => s.prefs);
  const update = useAppStore((s) => s.updatePrefs);
  const [fonts, setFonts] = useState<string[]>([]);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void invoke('list_system_fonts')
      .then((list) => {
        if (!cancelled) setFonts(list);
      })
      .catch(() => {
        if (!cancelled) setError('系统字体列表暂不可用，仍可使用内置 Geist。');
      });
    return () => {
      cancelled = true;
    };
  }, [open]);
  if (!open) return null;
  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="settings-title"
      onKeyDown={(e) => {
        if (e.key === 'Escape') useAppStore.setState({ settingsOpen: false });
      }}
    >
      <section className="modal settings">
        <h2 id="settings-title">设置</h2>
        <ThemePicker value={prefs.theme} onChange={(theme) => update({ theme })} />
        <div className="settings-group">
          <label className="settings-row">
            字体
            <select
              aria-label="字体"
              value={prefs.fontFamily}
              onChange={(e) => update({ fontFamily: e.target.value })}
            >
              <option value="">Geist（内置默认）</option>
              <option value="Geist Mono">Geist Mono（内置）</option>
              {fonts
                .filter((font) => font !== 'Geist' && font !== 'Geist Mono')
                .map((font) => (
                  <option key={font}>{font}</option>
                ))}
            </select>
          </label>
          <label className="settings-row">
            字体大小
            <input
              aria-label="字体大小"
              type="number"
              min="10"
              max="40"
              value={prefs.fontSize}
              onChange={(e) => update({ fontSize: Number(e.target.value) })}
            />
          </label>
          <label className="settings-row settings-checkbox">
            <input
              type="checkbox"
              checked={prefs.autoSave}
              onChange={(e) => update({ autoSave: e.target.checked })}
            />
            自动保存已命名 Markdown
          </label>
          <label className="settings-row">
            自动保存延时（毫秒）
            <input
              aria-label="自动保存延时"
              type="number"
              min="500"
              max="60000"
              step="500"
              value={prefs.autoSaveDelay}
              onChange={(e) => update({ autoSaveDelay: Number(e.target.value) })}
            />
          </label>
        </div>
        <fieldset className="settings-rich-tools">
          <legend>富文本编辑</legend>
          <div className="settings-group">
            <label className="settings-row settings-checkbox">
              <input
                type="checkbox"
                checked={prefs.showSelectionToolbar}
                onChange={(e) => update({ showSelectionToolbar: e.target.checked })}
              />
              选中文字时显示工具栏
            </label>
            <label className="settings-row settings-checkbox">
              <input
                type="checkbox"
                checked={prefs.showBlockEditButtons}
                onChange={(e) => update({ showBlockEditButtons: e.target.checked })}
              />
              鼠标划过段落时显示编辑按钮
            </label>
          </div>
        </fieldset>
        {error ? <p className="muted settings-hint">{error}</p> : null}
        <p className="muted settings-hint">
          ⌘/Ctrl + 加减号或滚轮调整字体，⌘/Ctrl + 0 复位。发生磁盘冲突时自动保存暂停。
        </p>
        <div className="modal-actions">
          <button
            type="button"
            className="btn-primary"
            autoFocus
            onClick={() => useAppStore.setState({ settingsOpen: false })}
          >
            完成
          </button>
        </div>
      </section>
    </div>
  );
}

export function useDocumentPreferences(): void {
  const prefs = useAppStore((s) => s.prefs);
  const docs = useAppStore((s) => s.docs);
  const modal = useAppStore((s) => s.modal);
  useEffect(() => {
    const style = document.documentElement.style;
    style.setProperty('--document-font-size', `${prefs.fontSize}px`);
    style.setProperty(
      '--document-font',
      prefs.fontFamily ? `${JSON.stringify(prefs.fontFamily)}, var(--sans)` : 'var(--sans)',
    );
    style.setProperty(
      '--document-code-font',
      prefs.fontFamily ? `${JSON.stringify(prefs.fontFamily)}, var(--mono)` : 'var(--mono)',
    );
    style.setProperty(
      '--reading-width',
      prefs.maxReadingWidth > 0 ? `${prefs.maxReadingWidth}px` : '100%',
    );
  }, [prefs]);
  useEffect(() => {
    const onWheel = (event: WheelEvent) => {
      if (!event.metaKey && !event.ctrlKey) return;
      if (!(event.target instanceof Element) || !event.target.closest('.content')) return;
      if (
        event.target.closest('.document-view[data-kind="image"], .document-view[data-kind="pdf"]')
      )
        return;
      event.preventDefault();
      const s = useAppStore.getState();
      s.updatePrefs({ fontSize: s.prefs.fontSize + (event.deltaY < 0 ? 1 : -1) });
    };
    window.addEventListener('wheel', onWheel, { passive: false });
    return () => window.removeEventListener('wheel', onWheel);
  }, []);
  useEffect(() => {
    if (!prefs.autoSave || modal) return;
    const pending = docs.filter(
      (d) =>
        isTextDocument(d) &&
        d.file &&
        !d.file.path.startsWith('virtual:') &&
        !d.paged &&
        !d.externalChanged &&
        isDirty(d),
    );
    if (!pending.length) return;
    const timer = setTimeout(() => {
      const s = useAppStore.getState();
      if (s.modal) return;
      for (const d of pending) void s.save(d.id);
    }, prefs.autoSaveDelay);
    return () => clearTimeout(timer);
  }, [docs, modal, prefs.autoSave, prefs.autoSaveDelay]);
}
