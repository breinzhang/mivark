import type { MessageKey } from '../../shared/i18n/messages';
import { useLocale, useTranslation } from '../../shared/i18n/react';
import { useId, useRef, useState } from 'react';
import type { JsonEntry, JsonValueType } from '../../shared/types';

export const TYPE_LABELS: Record<JsonValueType, MessageKey> = {
  object: 'jsonObject',
  array: 'jsonArray',
  string: 'jsonString',
  number: 'jsonNumber',
  boolean: 'jsonBoolean',
  null: 'jsonNull',
};

export const DEFAULT_TOKENS: Record<JsonValueType, string> = {
  object: '{}',
  array: '[]',
  string: '""',
  number: '0',
  boolean: 'false',
  null: 'null',
};

const JSON_NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

function TextField({
  label,
  name,
  value,
  numeric,
  readOnly,
  autoFocus,
  onAutoFocus,
  onEdit,
}: {
  label: string;
  name: 'key' | 'value';
  value: string;
  numeric?: boolean;
  readOnly?: boolean;
  autoFocus?: boolean;
  onAutoFocus?: () => void;
  onEdit(value: string): void;
}): React.ReactElement {
  const t = useTranslation();
  const id = useId();
  const composing = useRef(false);
  const [draft, setDraft] = useState<{ base: string; value: string; valid: boolean }>();
  const current = draft && (draft.base === value || !draft.valid) ? draft.value : value;
  const [invalid, setInvalid] = useState(false);
  const edit = (next: string) => {
    const valid = !composing.current && (!numeric || JSON_NUMBER.test(next));
    setDraft({ base: value, value: next, valid });
    if (valid) {
      setInvalid(false);
      onEdit(next);
    }
  };
  const props = {
    'aria-label': label,
    'aria-invalid': invalid || undefined,
    'aria-describedby': invalid ? id : undefined,
    autoFocus,
    className: `json-form-control json-form-${name}`,
    name,
    autoComplete: 'off',
    autoCapitalize: 'none',
    spellCheck: false,
    value: current,
    readOnly,
    onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      edit(event.currentTarget.value),
    onCompositionStart: () => {
      composing.current = true;
    },
    onCompositionEnd: (event: React.CompositionEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      composing.current = false;
      edit(event.currentTarget.value);
    },
    onFocus: autoFocus
      ? (event: React.FocusEvent<HTMLInputElement | HTMLTextAreaElement>) => {
          event.currentTarget.select();
          onAutoFocus?.();
        }
      : undefined,
    onBlur: () => {
      if (numeric) setInvalid(!JSON_NUMBER.test(current));
    },
    onKeyDown: (event: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      if (event.key === 'Escape' && numeric && !JSON_NUMBER.test(current)) {
        setDraft(undefined);
        setInvalid(false);
      }
    },
  };
  if (!numeric) return <textarea {...props} rows={current.includes('\n') ? 2 : 1} />;
  return (
    <div className="json-form-number">
      <input {...props} type="text" inputMode="decimal" />
      {invalid ? (
        <span id={id} role="alert">
          {t('invalidJsonNumber')}
        </span>
      ) : null}
    </div>
  );
}

export function AddJsonField({
  object,
  label,
  disabled,
  onClick,
}: {
  object: boolean;
  label?: string;
  disabled?: boolean;
  onClick(): void;
}): React.ReactElement {
  const t = useTranslation();
  return (
    <button
      type="button"
      className="json-form-add"
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
    >
      <svg
        width="14"
        height="14"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        aria-hidden="true"
      >
        <path d="M8 3.5v9m-4.5-4.5h9" strokeLinecap="round" strokeWidth="1.5" />
      </svg>
      {object ? t('addField') : t('addArrayItem')}
    </button>
  );
}

function FieldAction({
  label,
  path,
  disabled,
  className,
  onClick,
}: {
  label: string;
  path: string;
  disabled?: boolean;
  className: string;
  onClick(): void;
}): React.ReactElement {
  return (
    <button
      type="button"
      className={`json-form-action ${className}`}
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
    >
      <svg
        width="15"
        height="15"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        aria-hidden="true"
      >
        <path d={path} strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.5" />
      </svg>
    </button>
  );
}

function FormSelect(props: React.ComponentPropsWithoutRef<'select'>): React.ReactElement {
  return (
    <div className="json-form-select">
      <select {...props} className="json-form-control" />
    </div>
  );
}

export function JsonFormRow({
  entry,
  label,
  open,
  locked,
  addDisabled,
  atDepthLimit,
  focusNewField,
  onFocusNewField,
  copied,
  onToggle,
  onKeyChange,
  onTypeChange,
  onValueChange,
  onAdd,
  onRemove,
  onCopy,
}: {
  entry: JsonEntry;
  label: string;
  open: boolean;
  locked: boolean;
  addDisabled: boolean;
  atDepthLimit: boolean;
  focusNewField: boolean;
  onFocusNewField(): void;
  copied: boolean;
  onToggle(): void;
  onKeyChange(value: string): void;
  onTypeChange(value: JsonValueType): void;
  onValueChange(value: string): void;
  onAdd(): void;
  onRemove(): void;
  onCopy?: () => void;
}): React.ReactElement {
  const t = useTranslation();
  const locale = useLocale();
  return (
    <div className="json-form-fields">
      <div className="json-form-key-cell">
        {entry.hasChildren ? (
          <button
            type="button"
            className="json-visual-branch"
            aria-expanded={open}
            aria-label={t(open ? 'collapseValue' : 'expandValue', { label })}
            disabled={locked || atDepthLimit || entry.childCount === 0}
            onClick={onToggle}
          >
            <span className="json-visual-chevron" aria-hidden="true" />
          </button>
        ) : (
          <span aria-hidden="true" />
        )}
        {entry.keyRange ? (
          <TextField
            label={t('fieldName', { label })}
            name="key"
            value={entry.key}
            readOnly={locked}
            autoFocus={focusNewField}
            onAutoFocus={onFocusNewField}
            onEdit={onKeyChange}
          />
        ) : (
          <span className="json-form-index">{label}</span>
        )}
      </div>
      <FormSelect
        aria-label={t('fieldType', { label })}
        name="type"
        disabled={locked}
        value={entry.type}
        onChange={(event) => onTypeChange(event.currentTarget.value as JsonValueType)}
      >
        {Object.entries(TYPE_LABELS).map(([type, name]) => (
          <option key={type} value={type}>
            {t(name)}
          </option>
        ))}
      </FormSelect>
      {entry.hasChildren ? (
        <div className="json-form-collection">
          {!atDepthLimit ? (
            <AddJsonField
              object={entry.type === 'object'}
              label={t('addInside', { label })}
              disabled={addDisabled}
              onClick={onAdd}
            />
          ) : null}
          <span>
            {t(entry.type === 'object' ? 'jsonFields' : 'jsonItems', {
              count: entry.childCount.toLocaleString(locale),
            })}
          </span>
        </div>
      ) : entry.type === 'boolean' ? (
        <FormSelect
          aria-label={t('fieldValue', { label })}
          name="value"
          disabled={locked}
          value={entry.editValue}
          onChange={(event) => onValueChange(event.currentTarget.value)}
        >
          <option value="true">true</option>
          <option value="false">false</option>
        </FormSelect>
      ) : entry.type === 'null' ? (
        <span className="json-form-null">null</span>
      ) : entry.editValue === undefined ? (
        <span className="json-form-preview" title={t('fieldTooLong')}>
          {entry.preview}
        </span>
      ) : (
        <TextField
          key={entry.type}
          label={t('fieldValue', { label })}
          name="value"
          value={entry.editValue}
          numeric={entry.type === 'number'}
          readOnly={locked}
          autoFocus={focusNewField && !entry.keyRange}
          onAutoFocus={onFocusNewField}
          onEdit={onValueChange}
        />
      )}
      <div className="json-form-actions">
        {onCopy ? (
          <FieldAction
            label={copied ? t('copied') : t('copyFieldPath', { label })}
            path={copied ? 'm3 8 3 3 6-6' : 'M6 6h7v7H6zM3 10V3h7'}
            className="json-form-copy"
            disabled={locked}
            onClick={onCopy}
          />
        ) : null}
        {entry.remove ? (
          <FieldAction
            label={t('removeField', { label })}
            path="m4.5 4.5 7 7m0-7-7 7"
            className="json-form-remove"
            disabled={locked}
            onClick={onRemove}
          />
        ) : null}
      </div>
    </div>
  );
}
