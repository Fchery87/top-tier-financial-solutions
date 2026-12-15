import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({ usePathname: () => '/workspace/clients/c1/disputes' }));

import { ClientTabNav } from '@/components/workspace/client-detail/ClientTabNav';

describe('ClientTabNav', () => {
  it('renders ten links and marks only the active slug with aria-current="page"', () => {
    render(<ClientTabNav clientId="c1" />);
    const links = screen.getAllByRole('link');
    expect(links).toHaveLength(10);
    expect(screen.getByRole('link', { name: 'Agreements' })).toHaveAttribute('href', '/workspace/clients/c1/agreements');
    expect(screen.getByRole('link', { name: 'Overview' })).toHaveAttribute('href', '/workspace/clients/c1/overview');
    const current = links.filter((l) => l.getAttribute('aria-current') === 'page');
    expect(current).toHaveLength(1);
    expect(current[0]).toHaveTextContent('Disputes');
  });
});
