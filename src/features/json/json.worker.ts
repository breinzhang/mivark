/// <reference lib="webworker" />
// Keep the parsed document off the main thread and send one page at a time.
import type { JsonWorkerRequest, JsonWorkerResponse } from '../../shared/types';
import { formatJson, getChildren, parseJsonDocument } from './workerLogic';

let current: Extract<ReturnType<typeof parseJsonDocument>, { ok: true }>['document'] | undefined;

function respond(response: JsonWorkerResponse): void {
  self.postMessage(response);
}

self.onmessage = (event: MessageEvent<JsonWorkerRequest>) => {
  const req = event.data;
  try {
    switch (req.type) {
      case 'parse': {
        const result = parseJsonDocument(req.text);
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
          respond({ type: 'error', requestId: req.requestId, message: '文档未解析或已释放' });
          break;
        }
        const page = getChildren(current, req.branch, req.offset, req.limit);
        respond({ type: 'children', requestId: req.requestId, ...page });
        break;
      }
      case 'format':
        respond({ type: 'format', requestId: req.requestId, text: formatJson(req.text) });
        break;
      case 'dispose': {
        current = undefined;
        break;
      }
      default: {
        respond({
          type: 'error',
          requestId: (req as { requestId: number }).requestId,
          message: '未知请求',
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
