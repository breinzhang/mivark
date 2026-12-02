import { createTranslator, defaultLocale, type Locale } from '../../shared/i18n/messages';
/// <reference lib="webworker" />
// Keep the parsed document off the main thread and send one page at a time.
import type { JsonWorkerRequest, JsonWorkerResponse } from '../../shared/types';
import { formatJson, getChildren, parseJsonDocument } from './workerLogic';

let current: Extract<ReturnType<typeof parseJsonDocument>, { ok: true }>['document'] | undefined;

function respond(response: JsonWorkerResponse): void {
  self.postMessage(response);
}

self.onmessage = (event: MessageEvent<JsonWorkerRequest & { locale?: Locale }>) => {
  const req = event.data;
  const t = createTranslator(req.locale ?? defaultLocale);
  try {
    switch (req.type) {
      case 'parse': {
        const result = parseJsonDocument(req.text, t);
        if (result.ok) {
          current = result.document;
          respond({ type: 'parsed', requestId: req.requestId, ok: true });
        } else {
          current = undefined;
          respond({
            type: 'parsed',
            requestId: req.requestId,
            ok: false,
            error: result.error,
            ...(result.offset !== undefined ? { offset: result.offset } : {}),
          });
        }
        break;
      }
      case 'children': {
        if (current === undefined) {
          respond({ type: 'error', requestId: req.requestId, message: t('jsonDocumentReleased') });
          break;
        }
        const page = getChildren(current, req.branch, req.offset, req.limit, t);
        respond({ type: 'children', requestId: req.requestId, ...page });
        break;
      }
      case 'format':
        respond({ type: 'format', requestId: req.requestId, text: formatJson(req.text, t) });
        break;
      case 'dispose': {
        current = undefined;
        break;
      }
      default: {
        respond({
          type: 'error',
          requestId: (req as { requestId: number }).requestId,
          message: t('jsonUnknownRequest'),
        });
      }
    }
  } catch (e) {
    respond({
      type: 'error',
      requestId: req.requestId,
      message: e instanceof Error ? e.message : String(e),
    });
  }
};
