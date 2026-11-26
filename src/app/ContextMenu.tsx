import { useEffect, useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';

export interface MenuItem {
  label: string;
  run(): void;
  disabled?: boolean;
  danger?: boolean;
}

export function ContextMenu({
  target,
  label,
  items,
  close,
}: {
  target: { x: number; y: number };
  label: string;
  items: MenuItem[];
  close(restoreFocus: boolean): void;
}): React.ReactElement {
  const menu = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const popup = menu.current!;
    popup.style.left = `${Math.max(4, Math.min(target.x, window.innerWidth - popup.offsetWidth - 4))}px`;
    popup.style.top = `${Math.max(4, Math.min(target.y, window.innerHeight - popup.offsetHeight - 4))}px`;
    popup.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
  }, [target]);
  useEffect(() => {
    const dismiss = (event: PointerEvent) => {
      if (!menu.current?.contains(event.target as Node)) close(false);
    };
    const closeOnResize = () => close(false);
    window.addEventListener('pointerdown', dismiss);
    window.addEventListener('resize', closeOnResize);
    window.addEventListener('blur', closeOnResize);
    return () => {
      window.removeEventListener('pointerdown', dismiss);
      window.removeEventListener('resize', closeOnResize);
      window.removeEventListener('blur', closeOnResize);
    };
  }, [close]);
  return createPortal(
    <div
      ref={menu}
      className="context-menu"
      role="menu"
      aria-label={label}
      onKeyDown={(event) => {
        if (event.key === 'Escape' || event.key === 'Tab') {
          event.preventDefault();
          close(true);
        } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          const buttons = [...event.currentTarget.querySelectorAll('button:not(:disabled)')];
          const delta = event.key === 'ArrowDown' ? 1 : -1;
          (
            buttons[
              (buttons.indexOf(event.target as Element) + delta + buttons.length) % buttons.length
            ] as HTMLElement
          )?.focus();
        }
      }}
    >
      {items.map(({ label, run, disabled, danger }) => (
        <button
          key={label}
          role="menuitem"
          type="button"
          tabIndex={-1}
          disabled={disabled}
          className={danger ? 'danger' : undefined}
          onClick={() => {
            close(true);
            run();
          }}
        >
          {label}
        </button>
      ))}
    </div>,
    document.body,
  );
}
