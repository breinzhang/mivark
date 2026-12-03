import { prepareMarkdown } from './prepareMarkdown';

self.onmessage = ({ data: text }: MessageEvent<string>) => {
  try {
    // Outline entries already carry the source lines. Strip the remaining
    // positions to keep the Worker reply compact, as in the Reader path.
    self.postMessage(
      JSON.stringify(prepareMarkdown(text), (key, value: unknown) =>
        key === 'position' ? undefined : value,
      ),
    );
  } catch {
    self.postMessage(null);
  }
};
