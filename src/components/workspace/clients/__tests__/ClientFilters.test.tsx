import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ClientFilters } from '@/components/workspace/clients/ClientFilters';

describe('ClientFilters', () => {
  it('toggles Include archived and labels the search for screen readers', async () => {
    const onIncludeArchivedChange = vi.fn();
    render(
      <ClientFilters
        searchQuery="" onSearchChange={vi.fn()} selectedStatus="all" onStatusChange={vi.fn()} options={[{ value: 'all', label: 'All' }]}
        includeArchived={false} onIncludeArchivedChange={onIncludeArchivedChange}
      />,
    );
    expect(screen.getByRole('textbox', { name: 'Search clients by name, email or phone' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Include archived' }));
    expect(onIncludeArchivedChange).toHaveBeenCalledWith(true);
  });
});
