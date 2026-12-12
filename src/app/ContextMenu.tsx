import { Fragment, useEffect, useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';

export interface MenuItem {
  label: string;
  run(): void;
  disabled?: boolean;
  danger?: boolean;
  separatorBefore?: boolean;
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
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        if (event.key === 'Escape' || event.key === 'Tab') {
          event.preventDefault();
          close(true);
        } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
          event.preventDefault();
          const buttons = [
            ...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'),
          ];
          if (event.key === 'Home' || event.key === 'End') {
            buttons.at(event.key === 'Home' ? 0 : -1)?.focus();
            return;
          }
          const delta = event.key === 'ArrowDown' ? 1 : -1;
          const current = buttons.findIndex((button) => button === event.target);
          buttons[(current + delta + buttons.length) % buttons.length]?.focus();
        }
      }}
    >
      {items.map(({ label, run, disabled, danger, separatorBefore }, index) => (
        <Fragment key={label}>
          {index > 0 && separatorBefore && (
            <div className="context-menu-separator" role="separator" />
          )}
          <button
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
        </Fragment>
      ))}
    </div>,
    document.body,
  );
}
