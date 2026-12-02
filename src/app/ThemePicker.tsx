import { useTranslation } from '../shared/i18n/react';
import { getTheme, themes, type ThemeId } from '../shared/themes';
import { PreferencePicker } from './PreferencePicker';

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
  const t = useTranslation();
  const selected = getTheme(value)!;
  const themeName = ({ name }: (typeof themes)[number]) =>
    name === 'lightTheme' || name === 'darkTheme' ? t(name) : name;

  return (
    <PreferencePicker
      className="settings-row theme-picker"
      label={variant === 'status' ? t('changeTheme') : t('theme')}
      triggerLabel={t('currentTheme', { name: themeName(selected) })}
      statusIcon={variant === 'status' ? <PaletteIcon /> : undefined}
      value={value}
      choices={themes.map((theme) => ({
        value: theme.id,
        label: themeName(theme),
        icon: <ThemeSwatch id={theme.id} />,
      }))}
      onChange={onChange}
    />
  );
}
