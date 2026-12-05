import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const refresh = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }));
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }));

import { ClientHeader } from '@/components/workspace/client-detail/ClientHeader';

const scores = { transunion: 600, experian: 642, equifax: null };

describe('ClientHeader actions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({}) })));
  });

  it('refreshes the route', () => {
    render(<ClientHeader clientId="c1" name="Jane Doe" hasAnalysis scores={scores} />);
    fireEvent.click(screen.getByRole('button', { name: /Refresh/ }));
    expect(refresh).toHaveBeenCalled();
  });

  it('disables Audit Report without an analysis', () => {
    render(<ClientHeader clientId="c1" name="Jane Doe" hasAnalysis={false} scores={scores} />);
    expect(screen.getByRole('button', { name: /Audit Report/ })).toBeDisabled();
  });

  it('uploads a report then refreshes', async () => {
    render(<ClientHeader clientId="c1" name="Jane Doe" hasAnalysis scores={scores} />);
    fireEvent.click(screen.getByRole('button', { name: /Upload Report/ }));
    const input = document.getElementById('upload-file') as HTMLInputElement;
    const file = new File(['x'], 'r.pdf', { type: 'application/pdf' });
    fireEvent.change(input, { target: { files: [file] } });
    fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(fetch).toHaveBeenCalledWith('/api/workspace/credit-reports/upload', expect.objectContaining({ method: 'POST' }));
  });
});
