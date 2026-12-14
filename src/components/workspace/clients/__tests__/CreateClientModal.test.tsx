import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CreateClientModal } from '@/components/workspace/clients/CreateClientModal';

const toastMock = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock('sonner', () => ({ toast: toastMock }));

const ok = (body: unknown = {}) => new Response(JSON.stringify(body), { status: 200 });

async function fillAndAttach(container: HTMLElement) {
  await userEvent.type(screen.getByPlaceholderText('John'), 'Jo');
  await userEvent.type(screen.getByPlaceholderText('Doe'), 'Doe');
  await userEvent.type(screen.getByPlaceholderText('john@example.com'), 'jo@example.com');
  const input = container.querySelector('input[type="file"]') as HTMLInputElement;
  await userEvent.upload(input, new File(['x'], 'id.png', { type: 'image/png' }));
}

describe('CreateClientModal document uploads', () => {
  beforeEach(() => {
    toastMock.error.mockReset();
    URL.createObjectURL = vi.fn(() => 'blob:preview');
    URL.revokeObjectURL = vi.fn();
  });

  it('keeps a failed document selected, tells staff, and retries it without recreating the client', async () => {
    const calls: string[] = [];
    let uploads = 0;
    global.fetch = vi.fn(async (url: string) => {
      calls.push(url);
      if (url === '/api/workspace/clients') return ok({ id: 'client-1' });
      uploads += 1;
      return uploads === 1 ? new Response('{}', { status: 429 }) : ok();
    }) as never;
    const onClose = vi.fn();
    const onClientCreated = vi.fn();
    const { container } = render(<CreateClientModal open onClose={onClose} onClientCreated={onClientCreated} />);
    await fillAndAttach(container);

    await userEvent.click(screen.getByRole('button', { name: 'Add Client' }));

    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith(expect.stringContaining('failed to upload')));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByText('id.png')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Add Client' }));

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(calls.filter((url) => url === '/api/workspace/clients')).toHaveLength(1);
    expect(calls.filter((url) => url.endsWith('/documents'))).toHaveLength(2);
  });

  it('closes normally when every upload succeeds', async () => {
    global.fetch = vi.fn(async (url: string) => (url === '/api/workspace/clients' ? ok({ id: 'client-1' }) : ok())) as never;
    const onClose = vi.fn();
    const { container } = render(<CreateClientModal open onClose={onClose} onClientCreated={vi.fn()} />);
    await fillAndAttach(container);

    await userEvent.click(screen.getByRole('button', { name: 'Add Client' }));

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(toastMock.error).not.toHaveBeenCalled();
  });
});
