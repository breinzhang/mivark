import { expect, it } from 'vitest';
import { absolutePath, isPathWithin, parentPath } from '../../src/shared/fileActions';

it('copies Windows drive-rooted and UNC paths with their root separators', () => {
  expect(absolutePath('D:folder\\xxx.txt')).toBe('D:\\folder\\xxx.txt');
  expect(absolutePath('\\\\?\\D:\\folder\\xxx.txt')).toBe('D:\\folder\\xxx.txt');
  expect(absolutePath('\\\\?\\UNC\\server\\share\\file.md')).toBe('\\\\server\\share\\file.md');
});

it('keeps the root separator when revealing or moving a child of a drive root', () => {
  const root = '\\\\?\\D:\\';
  expect(parentPath(root + 'file.md')).toBe(root);
  expect(parentPath(root)).toBeNull();
  expect(isPathWithin(root + 'file.md', root)).toBe(true);
  expect(isPathWithin('/proj-other/file.md', '/proj')).toBe(false);
});
