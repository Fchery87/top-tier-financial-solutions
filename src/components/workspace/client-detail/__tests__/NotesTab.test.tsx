import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NotesTab } from '@/components/workspace/client-detail/NotesTab';

const refresh = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));

describe('NotesTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    global.fetch = vi.fn(async () => new Response('{}', { status: 200 })) as never;
  });

  it('adds a note and refreshes the route', async () => {
    render(<NotesTab clientId="c1" notes={[]} />);
    await userEvent.type(screen.getByPlaceholderText('Add a note...'), 'Called client');
    await userEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(global.fetch).toHaveBeenCalledWith('/api/workspace/notes', expect.objectContaining({ method: 'POST' }));
  });

  it('does not refresh when the save fails', async () => {
    global.fetch = vi.fn(async () => new Response('{}', { status: 500 })) as never;
    render(<NotesTab clientId="c1" notes={[]} />);
    await userEvent.type(screen.getByPlaceholderText('Add a note...'), 'x');
    await userEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(global.fetch).toHaveBeenCalled());
    expect(refresh).not.toHaveBeenCalled();
  });
});
