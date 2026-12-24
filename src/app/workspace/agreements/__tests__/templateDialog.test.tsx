import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import AgreementsPage from '../page';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }), usePathname: () => '/workspace/agreements' }));

describe('Create Agreement Template pop-up', () => {
  beforeEach(() => {
    global.fetch = vi.fn(async () => new Response(JSON.stringify({ items: [], templates: [] }))) as never;
  });

  const open = async () => {
    render(<AgreementsPage />);
    const trigger = screen.getByRole('button', { name: 'Create Template' });
    await userEvent.click(trigger);
    return { trigger, dialog: screen.getByRole('dialog', { name: 'Create Agreement Template' }) };
  };

  it('is a named dialog that takes focus and returns it on Escape', async () => {
    const { trigger, dialog } = await open();
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog.contains(document.activeElement)).toBe(true);
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(trigger).toHaveFocus();
  });

  it('ties every label to its field', async () => {
    const { dialog } = await open();
    for (const name of ['Template Name *', 'Version', 'Cancellation Period (Days)', 'Agreement Content (HTML) *', 'Active (available for use)']) {
      expect(screen.getByLabelText(name)).toBeInTheDocument();
    }
    expect(screen.getByRole('group', { name: 'Required Disclosures' })).toBeInTheDocument();
    dialog.querySelectorAll('input, select, textarea').forEach((field) => expect(field).toHaveAccessibleName());
  });

  it('opens the preview as its own dialog on top', async () => {
    await open();
    await userEvent.type(screen.getByLabelText('Agreement Content (HTML) *'), 'Hello');
    await userEvent.click(screen.getByRole('button', { name: 'Preview' }));
    const preview = screen.getByRole('dialog', { name: 'Agreement Preview' });
    expect(preview.contains(document.activeElement)).toBe(true);
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Agreement Preview' })).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Create Agreement Template' })).toBeInTheDocument();
  });
});
