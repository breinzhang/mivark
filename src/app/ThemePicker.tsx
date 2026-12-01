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

function PaletteIcon(): React.ReactElement {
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
      <path d="M12 3a9 9 0 1 0 0 18h1.5a1.8 1.8 0 0 0 1.4-2.9 1.6 1.6 0 0 1 1.3-2.6H19a2 2 0 0 0 2-2v-1.2A9 9 0 0 0 12 3Z" />
      <path d="M7 12h.01M9 7.7h.01m4.7-.6h.01m3.5 3h.01" strokeWidth="2.3" />
    </svg>
  );
}

export function ThemePicker({
  value,
  onChange,
  variant = 'settings',
}: {
  value: ThemeId;
  onChange(value: ThemeId): void;
  variant?: 'settings' | 'status';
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
  const selectTheme = (id: ThemeId) => {
    if (value !== id) onChange(id);
  };

  useLayoutEffect(() => {
    const menu = options.current;
    const checked = menu?.querySelector<HTMLButtonElement>('[role="radio"][aria-checked="true"]');
    if (!open || !menu || !checked) return;
    checked.focus({ preventScroll: true });
    const item = checked.getBoundingClientRect();
    const viewport = menu.getBoundingClientRect();
    if (item.top < viewport.top) menu.scrollTop += item.top - viewport.top;
    else if (item.bottom > viewport.bottom) menu.scrollTop += item.bottom - viewport.bottom;
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (!event.composedPath().includes(root.current!)) setOpen(false);
    };
    document.addEventListener('pointerdown', dismiss, true);
    return () => document.removeEventListener('pointerdown', dismiss, true);
  }, [open]);

  const moveFocusAndSelect = (targetIndex: number) => {
    const nextTheme = themes[targetIndex];
    if (!nextTheme) return;
    selectTheme(nextTheme.id);
    const radios = options.current?.querySelectorAll<HTMLButtonElement>('[role="radio"]');
    const targetButton = radios?.[targetIndex];
    if (!targetButton || !options.current) return;
    targetButton.focus({ preventScroll: true });
    const item = targetButton.getBoundingClientRect();
    const viewport = options.current.getBoundingClientRect();
    if (item.top < viewport.top) options.current.scrollTop += item.top - viewport.top;
    else if (item.bottom > viewport.bottom)
      options.current.scrollTop += item.bottom - viewport.bottom;
  };

  const optionList = open ? (
    <div
      ref={options}
      className={variant === 'status' ? 'theme-options theme-options-up' : 'theme-options'}
      id={optionsId}
      role="radiogroup"
      aria-labelledby={variant === 'settings' ? labelId : undefined}
      aria-label={variant === 'status' ? '切换主题' : undefined}
    >
      {themes.map(({ id, name }, index) => (
        <button
          key={id}
          type="button"
          role="radio"
          aria-checked={value === id}
          tabIndex={value === id ? 0 : -1}
          className="theme-option"
          onMouseDown={(event) => {
            // Keep focus in the menu until click commits on WebKit.
            if (event.button === 0) event.preventDefault();
          }}
          onClick={() => {
            selectTheme(id);
            close();
          }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
              event.preventDefault();
              moveFocusAndSelect((index + 1) % themes.length);
            } else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
              event.preventDefault();
              moveFocusAndSelect((index - 1 + themes.length) % themes.length);
            } else if (event.key === 'Home') {
              event.preventDefault();
              moveFocusAndSelect(0);
            } else if (event.key === 'End') {
              event.preventDefault();
              moveFocusAndSelect(themes.length - 1);
            } else if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              selectTheme(id);
              close();
            }
          }}
        >
          <ThemeSwatch id={id} />
          <span>{name}</span>
        </button>
      ))}
    </div>
  ) : null;

  if (variant === 'status') {
    return (
      <div
        ref={root}
        className="status-theme-picker"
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
        <button
          ref={trigger}
          type="button"
          className="icon-button status-theme-trigger"
          aria-label="切换主题"
          title="切换主题"
          aria-expanded={open}
          aria-controls={optionsId}
          onClick={() => setOpen((prev) => !prev)}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
            event.preventDefault();
            setOpen(true);
          }}
        >
          <PaletteIcon />
        </button>
        {optionList}
      </div>
    );
  }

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
          onClick={() => setOpen((prev) => !prev)}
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
        {optionList}
      </div>
    </div>
  );
}
