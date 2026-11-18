/// <reference lib="webworker" />
// JSON tree worker (02-ARCHITECTURE.md §7). One worker per JSON document:
// JSON.parse and tree walking stay off the main thread, the worker holds the
// parsed object, and only node pages cross the boundary.
import type { JsonWorkerRequest, JsonWorkerResponse } from '../../shared/types';
import { getChildren, tryParseJson } from './workerLogic';

let current: unknown;

function respond(response: JsonWorkerResponse): void {
  self.postMessage(response);
}

self.onmessage = (event: MessageEvent<JsonWorkerRequest>) => {
  const req = event.data;
  try {
    switch (req.type) {
      case 'parse': {
        const result = tryParseJson(req.text);
        if (result.ok) {
          current = result.value;
          respond({
            type: 'parsed',
            requestId: req.requestId,
            ok: true,
            rootType: result.rootType,
            ...(result.precisionLoss ? { precisionLoss: true } : {}),
          });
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
        const { nodes, total } = getChildren(current, req.pointer, req.offset, req.limit);
        respond({ type: 'children', requestId: req.requestId, nodes, total });
        break;
      }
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
