import '@testing-library/jest-dom/vitest';

// jsdom lacks ResizeObserver; TanStack Virtual needs it to start measuring.
if (!('ResizeObserver' in globalThis)) {
  class ResizeObserverStub {
    callback: ResizeObserverCallback;
    constructor(cb: ResizeObserverCallback) {
      this.callback = cb;
    }
    observe(target: Element): void {
      // Fire once with a plausible viewport so virtualizers can render.
      const contentRect = {
        width: 1024,
        height: 768,
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        right: 1024,
        bottom: 768,
        toJSON: () => ({}),
      } as DOMRectReadOnly;
      this.callback(
        [{ target, contentRect } as ResizeObserverEntry],
        this as unknown as ResizeObserver,
      );
    }
    unobserve(): void {}
    disconnect(): void {}
  }
  (globalThis as Record<string, unknown>).ResizeObserver = ResizeObserverStub;
  // TanStack Virtual reads element rects via getBoundingClientRect, which
  // jsdom always reports as 0; provide a plausible viewport-sized rect.
  Element.prototype.getBoundingClientRect = function (): DOMRect {
    return {
      width: 1024,
      height: 768,
      top: 0,
      left: 0,
      right: 1024,
      bottom: 768,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect;
  };
}

// CodeMirror measures text through Range.getClientRects / getBoundingClientRect;
// jsdom Ranges lack both, which surfaced as an unhandled exception failing the
// integration run (review 2026-11-03 验证记录). Empty rects make CodeMirror
// fall back to the element-level rect stubbed above.
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = function (): DOMRectList {
    return [] as unknown as DOMRectList;
  };
}
if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = function (): DOMRect {
    return {
      width: 0,
      height: 0,
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect;
  };
}

// jsdom lacks matchMedia; theme switch uses it.
if (!window.matchMedia) {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

// jsdom lacks IntersectionObserver; @milkdown/components' code-block node
// view registers itself against one in its constructor (mermaidBlockView
// tests construct the real CodeMirrorBlock).
if (!('IntersectionObserver' in globalThis)) {
  class IntersectionObserverStub {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
    takeRecords(): IntersectionObserverEntry[] {
      return [];
    }
  }
  (globalThis as Record<string, unknown>).IntersectionObserver = IntersectionObserverStub;
}
