import * as React from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ConfirmDialog } from '../ConfirmDialog';
import { Dialog } from '../Dialog';

describe('ConfirmDialog', () => {
  it('is a named, described dialog that takes focus and closes on Escape', async () => {
    const onOpenChange = vi.fn();
    render(<ConfirmDialog open onOpenChange={onOpenChange} title="Delete note" description="This cannot be undone." onConfirm={vi.fn()} />);
    const dialog = screen.getByRole('dialog', { name: 'Delete note' });
    expect(dialog).toHaveAccessibleDescription('This cannot be undone.');
    expect(dialog.contains(document.activeElement)).toBe(true);
    await userEvent.keyboard('{Escape}');
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('leaves no empty strip between the question and the buttons', () => {
    render(<ConfirmDialog open onOpenChange={vi.fn()} title="Discard changes?" description="It will be lost." variant="default" onConfirm={vi.fn()} />);
    expect(screen.getByRole('dialog').children).toHaveLength(2);
  });

  it('frees page scrolling when it and the dialog under it close together', async () => {
    function Both() {
      const [open, setOpen] = React.useState(false);
      const [confirming, setConfirming] = React.useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>Open</button>
          <Dialog open={open} onClose={() => setOpen(false)} title="Form">
            <button type="button" onClick={() => setConfirming(true)}>Ask</button>
          </Dialog>
          <ConfirmDialog open={confirming} onOpenChange={setConfirming} title="Discard?" description="Lost." confirmLabel="Discard" onConfirm={() => setOpen(false)} />
        </>
      );
    }
    render(<Both />);
    await userEvent.click(screen.getByRole('button', { name: 'Open' }));
    await userEvent.click(screen.getByRole('button', { name: 'Ask' }));
    await userEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(document.body.style.overflow).toBe('');
    expect(screen.getByRole('button', { name: 'Open' })).toHaveFocus();
  });
});
