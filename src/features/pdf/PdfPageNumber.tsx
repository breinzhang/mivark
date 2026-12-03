import { useId, useState, type FormEvent } from 'react';
import { useTranslation } from '../../shared/i18n/react';

export function PdfPageNumber({
  current,
  total,
  jump,
}: {
  current: number;
  total: number;
  jump(index: number): void;
}): React.ReactElement {
  const t = useTranslation();
  const id = useId();
  const hintId = useId();
  const errorId = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const [invalid, setInvalid] = useState(false);
  const value = draft ?? String(current);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const page = Number(value);
    if (!/^[0-9]+$/.test(value) || page < 1 || page > total) {
      setInvalid(true);
      event.currentTarget.querySelector('input')?.focus();
      return;
    }
    setInvalid(false);
    setDraft(null);
    jump(page - 1);
  }

  return (
    <form className="pdf-page-number" aria-label={t('pdfPageJump')} onSubmit={submit} noValidate>
      <label htmlFor={id}>{t('pdfPageNumber')}</label>
      <input
        id={id}
        name="page"
        type="text"
        inputMode="numeric"
        enterKeyHint="go"
        autoComplete="off"
        spellCheck={false}
        aria-invalid={invalid || undefined}
        aria-describedby={invalid ? hintId + ' ' + errorId : hintId}
        value={value}
        onFocus={(event) => event.currentTarget.select()}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
            setDraft(null);
            setInvalid(false);
          }
        }}
        onChange={(event) => {
          setInvalid(false);
          setDraft(event.currentTarget.value);
        }}
      />
      <span id={hintId}>{t('pdfPageTotal', { total })}</span>
      <button type="submit">{t('pdfJumpAction')}</button>
      {invalid ? (
        <span id={errorId} role="status">
          {t('pdfPageInvalid', { total })}
        </span>
      ) : null}
    </form>
  );
}
