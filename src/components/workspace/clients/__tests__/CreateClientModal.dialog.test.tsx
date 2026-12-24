import * as React from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { CreateClientModal } from '@/components/workspace/clients/CreateClientModal';

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

describe('Add Client pop-up', () => {
  const view = (onClose = vi.fn()) => {
    render(<CreateClientModal open onClose={onClose} onClientCreated={vi.fn()} />);
    return { onClose, dialog: screen.getByRole('dialog', { name: 'Add New Client' }) };
  };

  it('is a named dialog that takes focus and closes on Escape', async () => {
    const { dialog, onClose } = view();
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog.contains(document.activeElement)).toBe(true);
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalled();
  });

  it('names every field, including the document pickers, and keeps them reachable by keyboard', () => {
    const { dialog } = view();
    dialog.querySelectorAll('input, select, textarea').forEach((field) => {
      expect(field).toHaveAccessibleName();
      expect(field).not.toHaveClass('hidden');
    });
  });
});

describe('closing the Add Client pop-up', () => {
  function Host() {
    const [open, setOpen] = React.useState(true);
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>Reopen</button>
        <CreateClientModal open={open} onClose={() => setOpen(false)} onClientCreated={vi.fn()} />
      </>
    );
  }
  const fill = async () => {
    await userEvent.type(screen.getByLabelText('First Name *'), 'Sam');
    await userEvent.type(screen.getByLabelText('Last Name *'), 'Sample');
    await userEvent.type(screen.getByLabelText('Email *'), 'sam@example.com');
  };

  it('closes at once when nothing was typed', async () => {
    render(<Host />);
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('asks before discarding typed details', async () => {
    render(<Host />);
    await fill();
    await userEvent.keyboard('{Escape}');
    await userEvent.click(within(screen.getByRole('dialog', { name: 'Discard changes?' })).getByRole('button', { name: 'Keep editing' }));
    expect(screen.getByLabelText('First Name *')).toHaveValue('Sam');
  });

  it('ignores close requests while the client is being created', async () => {
    global.fetch = vi.fn(() => new Promise<Response>(() => {})) as never;
    render(<Host />);
    await fill();
    await userEvent.click(screen.getByRole('button', { name: 'Add Client' }));
    await userEvent.keyboard('{Escape}');
    expect(screen.getByRole('dialog', { name: 'Add New Client' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Discard changes?' })).not.toBeInTheDocument();
  });

  it('reopens empty after a partly failed upload, so the client cannot be created twice', async () => {
    URL.createObjectURL = vi.fn(() => 'blob:preview');
    URL.revokeObjectURL = vi.fn();
    global.fetch = vi.fn(async (url: string) => (url === '/api/workspace/clients'
      ? new Response(JSON.stringify({ id: 'client-1' }))
      : new Response('{}', { status: 500 }))) as never;
    render(<Host />);
    await fill();
    await userEvent.upload(document.querySelector('input[type="file"]') as HTMLInputElement, new File(['x'], 'id.png', { type: 'image/png' }));
    await userEvent.click(screen.getByRole('button', { name: 'Add Client' }));
    await screen.findByRole('button', { name: 'Retry uploads' });
    await userEvent.click(screen.getAllByRole('button', { name: 'Close' }).at(-1)!);
    await userEvent.click(within(screen.getByRole('dialog', { name: 'Discard changes?' })).getByRole('button', { name: 'Discard' }));
    await userEvent.click(screen.getByRole('button', { name: 'Reopen' }));
    expect(screen.getByLabelText('First Name *')).toHaveValue('');
    expect(screen.getByLabelText('Email *')).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Add Client' })).toBeInTheDocument();
  });
});
