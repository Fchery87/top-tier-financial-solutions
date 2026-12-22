import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { DisputeFilters } from '../DisputeFilters';

describe('DisputeFilters', () => {
  it('names both dropdowns', () => {
    const noop = vi.fn();
    render(<DisputeFilters selectedStatus="" onStatusChange={noop} selectedBureau="" onBureauChange={noop}
      showAwaitingOnly={false} onAwaitingToggle={noop} showOverdueOnly={false} onOverdueToggle={noop}
      onClearFilters={noop} onSaveAsDefault={noop} statusOptions={[]} bureauOptions={[]} />);

    expect(screen.getByRole('combobox', { name: 'Filter by status' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Filter by bureau' })).toBeInTheDocument();
  });
});
