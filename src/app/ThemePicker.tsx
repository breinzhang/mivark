import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { getTheme, themes, type ThemeId } from '../shared/themes';

function ThemeSwatch({ id }: { id: ThemeId }): React.ReactElement {
  return (
    <span className="theme-swatch" data-theme={id} aria-hidden="true">
      <span />
      <span />
    </span>
  );
}

export function ThemePicker({
  value,
  onChange,
}: {
  value: ThemeId;
  onChange(value: ThemeId): void;
}): React.ReactElement {
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const options = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const optionsId = useId();
  const labelId = useId();
  const selected = getTheme(value)!;
  const close = () => {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  };

  useLayoutEffect(() => {
    const menu = options.current;
    const checked = menu?.querySelector<HTMLInputElement>('input:checked');
    if (!open || !menu || !checked) return;
    checked.focus({ preventScroll: true });
    const item = checked.closest('label')!.getBoundingClientRect();
    const viewport = menu.getBoundingClientRect();
    if (item.bottom > viewport.bottom) menu.scrollTop += item.bottom - viewport.bottom;
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (!event.composedPath().includes(root.current!)) setOpen(false);
    };
    document.addEventListener('pointerdown', dismiss, true);
    return () => document.removeEventListener('pointerdown', dismiss, true);
  }, [open]);

  return (
    <div
      ref={root}
      className="theme-picker"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
      onKeyDown={(event) => {
        if (!open || event.key !== 'Escape') return;
        event.stopPropagation();
        event.preventDefault();
        close();
      }}
    >
      <span id={labelId}>主题</span>
      <div className="theme-picker-control">
        <button
          ref={trigger}
          className="theme-picker-trigger"
          type="button"
          aria-label={`主题：${selected.name}`}
          aria-expanded={open}
          aria-controls={optionsId}
          onClick={() => setOpen(!open)}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
            event.preventDefault();
            setOpen(true);
          }}
        >
          <ThemeSwatch id={value} />
          <span>{selected.name}</span>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="m4 6 4 4 4-4" stroke="currentColor" strokeWidth="1.5" />
          </svg>
        </button>
        {open ? (
          <div
            ref={options}
            className="theme-options"
            id={optionsId}
            role="radiogroup"
            aria-labelledby={labelId}
          >
            {themes.map(({ id, name }) => (
              <label
                className="theme-option"
                key={id}
                onMouseDown={(event) => {
                  // WebKit can blur the focused radio before dispatching a label click.
                  if (event.button === 0) event.preventDefault();
                }}
                onClick={(event) => {
                  if (event.detail === 0) return;
                  event.preventDefault();
                  if (value !== id) onChange(id);
                  close();
                }}
              >
                <input
                  type="radio"
                  name={optionsId}
                  value={id}
                  checked={value === id}
                  onChange={(event) => {
                    // Native radio navigation dispatches a click with no pointer count.
                    if (
                      !(event.nativeEvent instanceof MouseEvent) ||
                      event.nativeEvent.detail === 0
                    )
                      onChange(id);
                  }}
                  onKeyDown={(event) => {
                    if (event.key !== 'Enter' && event.key !== ' ') return;
                    event.preventDefault();
                    onChange(id);
                    close();
                  }}
                />
                <ThemeSwatch id={id} />
                <span>{name}</span>
              </label>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}
