import { getLocale, t } from '../../shared/i18n/locale';
// Per-document JSON worker client: promise correlation by requestId,
// structured round-trip with the protocol in 04-INTERFACES §4.
import type { JsonDiagnostic, JsonWorkerRequest, JsonWorkerResponse } from '../../shared/types';

type Pending = {
  resolve: (r: JsonWorkerResponse) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export interface JsonClient {
  parse(text: string, timeoutMs?: number): Promise<Extract<JsonWorkerResponse, { type: 'parsed' }>>;
  validate(text: string): Promise<JsonDiagnostic | null>;
  children(
    branch: string,
    offset: number,
    limit: number,
    timeoutMs?: number,
  ): Promise<Extract<JsonWorkerResponse, { type: 'children' }>>;
  format(text: string): Promise<string>;
  dispose(): void;
}

const DEFAULT_TIMEOUT = 30_000;

export function createJsonClient(): JsonClient {
  const worker: Worker = new Worker(new URL('./json.worker.ts', import.meta.url), {
    type: 'module',
  });
  let nextRequestId = 1;
  const pending = new Map<number, Pending>();

  worker.onmessage = (event: MessageEvent<JsonWorkerResponse>) => {
    const entry = pending.get(event.data.requestId);
    if (!entry) return;
    pending.delete(event.data.requestId);
    clearTimeout(entry.timer);
    if (event.data.type === 'error') entry.reject(new Error(event.data.message));
    else entry.resolve(event.data);
  };

  worker.onerror = (event) => {
    const message = event.message || t('jsonWorkerCrash');
    for (const [, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(message));
    }
    pending.clear();
  };

  const send = (req: JsonWorkerRequest, timeoutMs: number): Promise<JsonWorkerResponse> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(req.requestId);
        reject(new Error(t('jsonWorkerTimeout', { timeout: timeoutMs })));
      }, timeoutMs);
      pending.set(req.requestId, { resolve, reject, timer });
      worker.postMessage({ ...req, locale: getLocale() });
    });

  return {
    parse: (text, timeoutMs = DEFAULT_TIMEOUT) =>
      send({ type: 'parse', requestId: nextRequestId++, text }, timeoutMs) as Promise<
        Extract<JsonWorkerResponse, { type: 'parsed' }>
      >,
    validate: async (text) => {
      const response = await send(
        { type: 'validate', requestId: nextRequestId++, text },
        DEFAULT_TIMEOUT,
      );
      return response.type === 'validated' ? response.diagnostic : null;
    },
    children: (branch, offset, limit, timeoutMs = DEFAULT_TIMEOUT) =>
      send(
        { type: 'children', requestId: nextRequestId++, branch, offset, limit },
        timeoutMs,
      ) as Promise<Extract<JsonWorkerResponse, { type: 'children' }>>,
    format: async (text) => {
      const response = await send(
        { type: 'format', requestId: nextRequestId++, text },
        DEFAULT_TIMEOUT,
      );
      if (response.type !== 'format') throw new Error(t('jsonFormatFailed'));
      return response.text;
    },
    dispose: () => {
      try {
        worker.postMessage({
          type: 'dispose',
          requestId: nextRequestId++,
        } satisfies JsonWorkerRequest);
      } catch {
        /* worker may already be gone */
      }
      for (const [, entry] of pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(t('jsonViewerClosed')));
      }
      pending.clear();
      worker.terminate();
    },
  };
}
