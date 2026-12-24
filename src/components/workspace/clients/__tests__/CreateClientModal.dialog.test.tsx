import { render, screen } from '@testing-library/react';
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
