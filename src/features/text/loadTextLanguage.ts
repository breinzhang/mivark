import { LanguageDescription, type Language } from '@codemirror/language';
import { languages } from '@codemirror/language-data';

export async function loadTextLanguage(name: string): Promise<Language | undefined> {
  if (name === 'JSON with comments') {
    const { javascriptLanguage } = await import('@codemirror/lang-javascript');
    // Treat the leading brace as an object while allowing comments and trailing commas.
    return javascriptLanguage.configure({ top: 'SingleExpression' }, name);
  }
  return (await LanguageDescription.matchLanguageName(languages, name, false)?.load())?.language;
}
