export const themes = [
  { id: 'light', name: 'lightTheme', scheme: 'light' },
  { id: 'dark', name: 'darkTheme', scheme: 'dark' },
  { id: 'catppuccin-latte', name: 'Catppuccin Latte', scheme: 'light' },
  { id: 'catppuccin-frappe', name: 'Catppuccin Frappé', scheme: 'dark' },
  { id: 'catppuccin-macchiato', name: 'Catppuccin Macchiato', scheme: 'dark' },
  { id: 'catppuccin-mocha', name: 'Catppuccin Mocha', scheme: 'dark' },
  { id: 'solarized-light', name: 'Solarized Light', scheme: 'light' },
  { id: 'nord', name: 'Nord', scheme: 'dark' },
  { id: 'dracula', name: 'Dracula', scheme: 'dark' },
] as const;

type Theme = (typeof themes)[number];
export type ThemeId = Theme['id'];

export function getTheme(id: unknown): Theme | undefined {
  return themes.find((theme) => theme.id === id);
}

export const THEME_CHANGE_EVENT = 'mivark-theme-change';
