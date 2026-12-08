import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { PagedTextViewer } from '../../src/features/json/RawViewer';
import { setIpcBackend, type IpcBackend } from '../../src/shared/ipc';
import type { PageResult } from '../../src/shared/types';

afterEach(cleanup);

it('ignores the previous file page when its request resolves after switching files', async () => {
  let finishOld!: (page: PageResult) => void;
  const read = vi.fn(({ path }: { path: string }) =>
    path === '/old.json'
      ? new Promise<PageResult>((resolve) => {
          finishOld = resolve;
        })
      : Promise.resolve({ text: 'NEW CONTENT', nextByteOffset: 11, eof: true }),
  );
  setIpcBackend({ read_file_page: read } as unknown as IpcBackend);
  const { container, rerender } = render(<PagedTextViewer path="/old.json" fileToken="old" />);
  await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
  rerender(<PagedTextViewer path="/new.json" fileToken="new" />);
  await waitFor(() =>
    expect(container.querySelector('.cm-content')).toHaveTextContent('NEW CONTENT'),
  );
  await act(async () => finishOld({ text: 'STALE CONTENT', nextByteOffset: 13, eof: true }));
  expect(container.querySelector('.cm-content')).not.toHaveTextContent('STALE CONTENT');
  expect(screen.getByText('已到文件末尾')).toBeDisabled();
});

it('shows initial page failure instead of presenting a silent empty document', async () => {
  setIpcBackend({
    read_file_page: () => Promise.reject(new Error('page unavailable')),
  } as unknown as IpcBackend);
  render(<PagedTextViewer path="/bad.json" fileToken="bad" />);
  expect(await screen.findByText('page unavailable')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '加载更多' })).toBeDisabled();
});
