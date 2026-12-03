import { startTransition, useEffect, useState } from 'react';
import type { PreparedMarkdown } from './prepareMarkdown';

// The Reader threshold applies in every mode. Keeping the result at the
// document view lets Split and mode switches share one parse per text value.
const OFF_THREAD_MIN_LENGTH = 256 * 1024;

export function usePreparedMarkdown(text: string) {
  const [prepared, setPrepared] = useState<{ text: string; result: PreparedMarkdown | null }>();

  useEffect(() => {
    let worker: Worker | undefined;
    let active = true;
    const finish = (result: PreparedMarkdown | null) => {
      if (active) startTransition(() => setPrepared({ text, result }));
    };
    const fallBack = () => {
      worker?.terminate();
      void import('./prepareMarkdown')
        .then(({ prepareMarkdown }) => {
          if (active) finish(prepareMarkdown(text));
        })
        .catch(() => finish(null));
    };

    if (text.length < OFF_THREAD_MIN_LENGTH || typeof Worker === 'undefined') {
      fallBack();
    } else {
      try {
        worker = new Worker(new URL('./reader.worker.ts', import.meta.url), { type: 'module' });
        worker.onmessage = ({ data }: MessageEvent<string | null>) => {
          worker?.terminate();
          if (data === null) {
            fallBack();
            return;
          }
          try {
            finish(JSON.parse(data) as PreparedMarkdown);
          } catch {
            fallBack();
          }
        };
        worker.onerror = fallBack;
        worker.onmessageerror = fallBack;
        worker.postMessage(text);
      } catch {
        fallBack();
      }
    }
    return () => {
      active = false;
      worker?.terminate();
    };
  }, [text]);

  return prepared;
}
