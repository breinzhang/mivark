import { describe, expect, it } from 'vitest';
import { resolveCreateDirectory } from '../../src/app/Explorer';

describe('resolveCreateDirectory', () => {
  it('returns the root directory when nothing is selected or root is selected', () => {
    expect(resolveCreateDirectory('/proj', null)).toBe('/proj');
    expect(resolveCreateDirectory('/proj', { path: '/proj', isDir: true })).toBe('/proj');
  });

  it('returns the selected folder when a directory is selected', () => {
    expect(resolveCreateDirectory('/proj', { path: '/proj/notes', isDir: true })).toBe(
      '/proj/notes',
    );
    expect(resolveCreateDirectory('/proj', { path: '/proj/notes/sub', isDir: true })).toBe(
      '/proj/notes/sub',
    );
  });

  it('returns the parent directory when a file is selected', () => {
    expect(resolveCreateDirectory('/proj', { path: '/proj/readme.md', isDir: false })).toBe(
      '/proj',
    );
    expect(resolveCreateDirectory('/proj', { path: '/proj/notes/todo.md', isDir: false })).toBe(
      '/proj/notes',
    );
    expect(resolveCreateDirectory('/proj', { path: '/proj/notes/sub/deep.md', isDir: false })).toBe(
      '/proj/notes/sub',
    );
  });

  it('falls back to root when the selected path is outside the root', () => {
    expect(resolveCreateDirectory('/proj', { path: '/other/file.md', isDir: false })).toBe('/proj');
    expect(resolveCreateDirectory('/proj', { path: '/other/dir', isDir: true })).toBe('/proj');
  });

  it('handles Windows paths consistently', () => {
    expect(
      resolveCreateDirectory('C:\\proj', { path: 'C:\\proj\\notes\\todo.md', isDir: false }),
    ).toBe('C:\\proj\\notes');
    expect(resolveCreateDirectory('C:\\proj', { path: 'C:\\proj\\readme.md', isDir: false })).toBe(
      'C:\\proj',
    );
    expect(resolveCreateDirectory('C:\\proj', { path: 'C:\\proj\\notes', isDir: true })).toBe(
      'C:\\proj\\notes',
    );
  });
});
