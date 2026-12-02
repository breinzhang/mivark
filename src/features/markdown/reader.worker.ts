import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { readerRemarkPlugins } from './markdownPlugins';

const processor = unified().use(remarkParse).use(readerRemarkPlugins);

self.onmessage = ({ data: text }: MessageEvent<string>) => {
  try {
    const tree = processor.runSync(processor.parse(text));
    // Reader uses node content, not source locations. Keep the worker reply
    // compact and let the receiving WebView decode the tree from one string.
    self.postMessage(
      JSON.stringify(tree, (key, value: unknown) => (key === 'position' ? undefined : value)),
    );
  } catch {
    self.postMessage(null);
  }
};
