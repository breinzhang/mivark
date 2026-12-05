import { describe, expect, it } from 'vitest';
import {
  computeInitialExpanded,
  computeInitialSelection,
  filterMoveTargets,
  formatDestinationPath,
} from '../../src/app/MoveDestination';
import type { DirEntry } from '../../src/shared/types';

function dir(path: string, name: string): DirEntry {
  return { path, name, isDir: true, fileKind: null, sizeBytes: 0 };
}

function file(path: string, name: string): DirEntry {
  return { path, name, isDir: false, fileKind: 'markdown', sizeBytes: 12 };
}

describe('MoveDestination helpers', () => {
  it('selects the current parent folder when inside the workspace root', () => {
    expect(computeInitialSelection('/proj', '/proj/readme.md')).toBe('/proj');
    expect(computeInitialSelection('/proj', '/proj/notes/todo.md')).toBe('/proj/notes');
    expect(computeInitialSelection('/proj', '/proj/a/b/c/file.md')).toBe('/proj/a/b/c');
    expect(computeInitialSelection('/proj', '/other/file.md')).toBe('/proj');
  });

  it('auto-expands root and all ancestor folders of the source current parent', () => {
    expect([...computeInitialExpanded('/proj', '/proj/notes')]).toEqual(['/proj']);
    expect([...computeInitialExpanded('/proj', '/proj/notes/todo.md')]).toEqual(['/proj']);
    expect([...computeInitialExpanded('/proj', '/proj/a/b/c/todo.md')].sort()).toEqual([
      '/proj',
      '/proj/a',
      '/proj/a/b',
    ]);
    expect([...computeInitialExpanded('/', '/a/b/file.md')].sort()).toEqual(['/', '/a']);
    expect([...computeInitialExpanded('C:\\proj', 'C:\\proj\\a\\b\\file.md')].sort()).toEqual([
      'C:\\proj',
      'C:\\proj\\a',
    ]);
  });

  it('filters out non-directories, the source itself, and descendants of source', () => {
    const entries: DirEntry[] = [
      dir('/proj/archive', 'archive'),
      dir('/proj/notes', 'notes'),
      dir('/proj/notes/sub', 'sub'),
      dir('/proj/notes-backup', 'notes-backup'),
      file('/proj/readme.md', 'readme.md'),
    ];
    expect(filterMoveTargets(entries, '/proj/notes').map((entry) => entry.path)).toEqual([
      '/proj/archive',
      '/proj/notes-backup',
    ]);
  });

  it('formats project-relative destination paths cleanly', () => {
    expect(formatDestinationPath('/proj', '/proj')).toBe('proj/');
    expect(formatDestinationPath('/proj', '/proj/archive/2026')).toBe('proj/archive/2026');
    expect(formatDestinationPath('/', '/')).toBe('/');
    expect(formatDestinationPath('/', '/docs/notes')).toBe('/docs/notes');
    expect(formatDestinationPath('/proj', '/outside/dir')).toBe('/outside/dir');
  });
});
