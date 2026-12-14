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

    await userEvent.click(screen.getByRole('button', { name: 'Retry uploads' }));

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(calls.filter((url) => url === '/api/workspace/clients')).toHaveLength(1);
    expect(calls.filter((url) => url.endsWith('/documents'))).toHaveLength(2);
  });

  it('locks the client fields once the client exists, so a document retry cannot suggest edits are saved', async () => {
    let uploads = 0;
    global.fetch = vi.fn(async (url: string) => {
      if (url === '/api/workspace/clients') return ok({ id: 'client-1' });
      uploads += 1;
      return uploads === 1 ? new Response('{}', { status: 500 }) : ok();
    }) as never;
    const { container } = render(<CreateClientModal open onClose={vi.fn()} onClientCreated={vi.fn()} />);
    await fillAndAttach(container);
    expect(screen.getByPlaceholderText('John')).toBeEnabled();

    await userEvent.click(screen.getByRole('button', { name: 'Add Client' }));

    await waitFor(() => expect(screen.getByPlaceholderText('John')).toBeDisabled());
    expect(screen.getByPlaceholderText('john@example.com')).toBeDisabled();
    expect(screen.getByText(/client was created/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry uploads' })).toBeInTheDocument();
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

describe('CreateClientModal payload and errors', () => {
  beforeEach(() => {
    toastMock.error.mockReset();
  });

  async function fillRequired() {
    await userEvent.type(screen.getByPlaceholderText('John'), 'Ada');
    await userEvent.type(screen.getByPlaceholderText('Doe'), 'Lovelace');
    await userEvent.type(screen.getByPlaceholderText('john@example.com'), 'ada@example.com');
  }

  it('sends blank optional fields (including DOB) as null and the chosen initial engagement', async () => {
    const bodies: Record<string, unknown>[] = [];
    global.fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return ok({ id: 'client-1' });
    }) as never;
    const onClose = vi.fn();
    render(<CreateClientModal open onClose={onClose} onClientCreated={vi.fn()} />);
    await fillRequired();
    await userEvent.selectOptions(screen.getByLabelText('Initial engagement'), 'credit_audit');

    await userEvent.click(screen.getByRole('button', { name: 'Add Client' }));

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(bodies[0]).toMatchObject({
      first_name: 'Ada', last_name: 'Lovelace', email: 'ada@example.com',
      date_of_birth: null, phone: null, street_address: null, ssn_last_4: null, notes: null,
      service_type: 'credit_audit',
    });
  });

  it('shows the API refusal in a toast and keeps the form open', async () => {
    global.fetch = vi.fn(async () => new Response(JSON.stringify({ error: 'Invalid request payload' }), { status: 400 })) as never;
    const onClose = vi.fn();
    render(<CreateClientModal open onClose={onClose} onClientCreated={vi.fn()} />);
    await fillRequired();

    await userEvent.click(screen.getByRole('button', { name: 'Add Client' }));

    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith('Invalid request payload'));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByPlaceholderText('John')).toBeEnabled();
  });
});
