import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactElement } from 'react';

export function PreferencePicker<Value extends string>({
  label,
  className = 'settings-row',
  triggerLabel,
  statusIcon,
  value,
  choices,
  onChange,
}: {
  label: string;
  className?: string;
  triggerLabel?: string;
  statusIcon?: ReactElement;
  value: Value;
  choices: readonly { value: Value; label: string; lang?: string; icon?: ReactElement }[];
  onChange(value: Value): void;
}): ReactElement {
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const options = useRef<HTMLDivElement>(null);
  const typeahead = useRef({ prefix: '', time: 0 });
  const [open, setOpen] = useState(false);
  const optionsId = useId();
  const labelId = useId();
  const selectedId = useId();
  const selected = choices.find((choice) => choice.value === value);

  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };

  useLayoutEffect(() => {
    if (!open) return;
    typeahead.current = { prefix: '', time: 0 };
    const checked = options.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]');
    if (checked) focusOption(checked);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (root.current && !event.composedPath().includes(root.current)) setOpen(false);
    };
    document.addEventListener('pointerdown', dismiss, true);
    return () => document.removeEventListener('pointerdown', dismiss, true);
  }, [open]);

  const select = (next: Value) => {
    if (next !== value) onChange(next);
  };

  const moveFocusAndSelect = (index: number) => {
    const target = options.current?.querySelectorAll<HTMLButtonElement>('[role="radio"]')[index];
    const choice = choices[index];
    if (!target || !choice) return;
    select(choice.value);
    focusOption(target);
  };

  const optionList = open ? (
    <div
      ref={options}
      className={statusIcon ? 'picker-options picker-options-up' : 'picker-options'}
      id={optionsId}
      role="radiogroup"
      aria-labelledby={statusIcon ? undefined : labelId}
      aria-label={statusIcon ? label : undefined}
    >
      {choices.map((choice, index) => (
        <button
          key={choice.value}
          type="button"
          role="radio"
          aria-checked={value === choice.value}
          tabIndex={value === choice.value ? 0 : -1}
          lang={choice.lang}
          className="picker-option"
          onMouseDown={(event) => {
            // Keep focus in the menu until click commits on WebKit.
            if (event.button === 0) event.preventDefault();
          }}
          onClick={() => {
            select(choice.value);
            close();
          }}
          onKeyDown={(event) => {
            const { key } = event;
            if (key === 'ArrowDown' || key === 'ArrowRight') {
              event.preventDefault();
              moveFocusAndSelect((index + 1) % choices.length);
            } else if (key === 'ArrowUp' || key === 'ArrowLeft') {
              event.preventDefault();
              moveFocusAndSelect((index - 1 + choices.length) % choices.length);
            } else if (key === 'Home' || key === 'End') {
              event.preventDefault();
              moveFocusAndSelect(key === 'Home' ? 0 : choices.length - 1);
            } else if (
              key.length === 1 &&
              key !== ' ' &&
              !event.altKey &&
              !event.ctrlKey &&
              !event.metaKey
            ) {
              const letter = key.toLocaleLowerCase();
              const previous = typeahead.current;
              const prefix =
                event.timeStamp - previous.time < 700 ? previous.prefix + letter : letter;
              typeahead.current = { prefix, time: event.timeStamp };
              const start = prefix.length === 1 ? (index + 1) % choices.length : index;
              const ordered = [...choices.slice(start), ...choices.slice(0, start)];
              const match = ordered.findIndex(({ label }) =>
                label.toLocaleLowerCase().startsWith(prefix),
              );
              if (match >= 0) moveFocusAndSelect((start + match) % choices.length);
            }
          }}
        >
          {choice.icon}
          <span className="picker-label">{choice.label}</span>
        </button>
      ))}
    </div>
  ) : null;

  const button = (
    <button
      ref={trigger}
      type="button"
      className={
        statusIcon ? 'icon-button status-theme-trigger' : 'settings-control picker-trigger'
      }
      aria-label={statusIcon ? label : triggerLabel}
      aria-labelledby={statusIcon || triggerLabel ? undefined : `${labelId} ${selectedId}`}
      title={statusIcon ? label : undefined}
      aria-expanded={open}
      aria-controls={open ? optionsId : undefined}
      onClick={() => setOpen((prev) => !prev)}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
        event.preventDefault();
        setOpen(true);
      }}
    >
      {statusIcon ?? (
        <>
          {selected?.icon}
          <span className="picker-label" id={selectedId} lang={selected?.lang}>
            {selected?.label ?? value}
          </span>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="m4 6 4 4 4-4" stroke="currentColor" strokeWidth="1.5" />
          </svg>
        </>
      )}
    </button>
  );

  return (
    <div
      ref={root}
      className={statusIcon ? 'status-theme-picker' : className}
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
      {statusIcon ? (
        <>
          {button}
          {optionList}
        </>
      ) : (
        <>
          <span id={labelId}>{label}</span>
          <div className="picker-control">
            {button}
            {optionList}
          </div>
        </>
      )}
    </div>
  );
}

function focusOption(option: HTMLButtonElement): void {
  option.focus({ preventScroll: true });
  option.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
}
