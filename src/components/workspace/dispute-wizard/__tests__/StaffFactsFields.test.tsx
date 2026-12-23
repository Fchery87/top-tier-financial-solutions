import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { StaffFactsFields } from '../StaffFactsFields';

const targets = [
  { key: 'a:experian', itemId: 'a', bureau: 'experian', label: 'Alpha Lending' },
  { key: 'a:equifax', itemId: 'a', bureau: 'equifax', label: 'Alpha Lending' },
];

describe('StaffFactsFields', () => {
  it('has a labelled group for each item and bureau, and says when a wrong field is partly filled', () => {
    render(<StaffFactsFields targets={targets} withWrongField setDrafts={vi.fn()}
      drafts={{ 'a:experian': { field: 'balance', reported: '', accurate: '', frivolousReason: '' } }} />);

    expect(screen.getByRole('group', { name: 'Alpha Lending at Experian' })).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Alpha Lending at Equifax' })).toBeInTheDocument();
    expect(screen.getAllByLabelText('Wrong field')).toHaveLength(2);
    expect(screen.getByLabelText(/Only if Equifax called an earlier dispute/)).toBeInTheDocument();
    expect(screen.getAllByRole('alert')).toHaveLength(1);
  });
});
