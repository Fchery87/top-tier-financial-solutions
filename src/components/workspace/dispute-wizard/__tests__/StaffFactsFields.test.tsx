import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { StaffFactsFields } from '../StaffFactsFields';
import {
  applyHistoryQuestions,
  clearHistoryAnswersFromDrafts,
  pruneRecordByKeys,
} from '../services/historyQuestions';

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

  it('hides earlierResult and differentItem by default until history needs them', () => {
    render(<StaffFactsFields targets={targets} withWrongField setDrafts={vi.fn()} drafts={{}} />);
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  });

  it('shows earlierResult and differentItem with the dispute dates only for items that need them, and announces them', () => {
    const setDrafts = vi.fn();
    render(
      <StaffFactsFields
        targets={targets}
        withWrongField={false}
        setDrafts={setDrafts}
        drafts={{}}
        historyQuestions={{
          'a:experian': {
            earlierResult: { disputes: [{ id: 'd1', sentDate: '2026-10-01' }] },
            differentItem: { disputes: [{ id: 'u1', sentDate: '2026-09-12' }, { id: 'u2', sentDate: '2026-09-20' }] },
          },
        }}
      />,
    );

    const resultSelect = screen.getByLabelText(/Your letter sent on Oct 1, 2026 covered several items/i);
    const diffCheckbox = screen.getByRole('checkbox', { name: /Sep 12, 2026 and Sep 20, 2026/i });
    expect(screen.getAllByRole('combobox')).toHaveLength(1);
    expect(screen.getAllByRole('checkbox')).toHaveLength(1);
    expect(screen.getByRole('status')).toHaveTextContent(/Oct 1, 2026/);
    expect(screen.getByRole('status')).toHaveTextContent(/Sep 12, 2026/);

    fireEvent.change(resultSelect, { target: { value: 'verified' } });
    fireEvent.click(diffCheckbox);
    const results = setDrafts.mock.calls.map(([update]) => update({}));
    expect(results[0]['a:experian']).toMatchObject({ earlierResult: 'verified' });
    expect(results[1]['a:experian']).toMatchObject({ differentItem: true });
  });

  it('shows the updated date and alerts staff after a history changed refusal', () => {
    render(
      <StaffFactsFields
        targets={[targets[0]]}
        withWrongField={false}
        setDrafts={vi.fn()}
        drafts={{ 'a:experian': { field: '', reported: '', accurate: '', frivolousReason: '', earlierResult: '' } }}
        historyQuestions={{
          'a:experian': {
            earlierResult: { disputes: [{ id: 'd2', sentDate: '2026-11-05' }], historyChanged: true },
          },
        }}
      />,
    );

    expect(screen.getByRole('alert')).toHaveTextContent(/history changed/i);
    const select = screen.getByLabelText(/Nov 5, 2026/);
    expect(select).toHaveValue('');
    expect(select).toHaveAccessibleDescription(/history changed/i);
  });

  it('resets the old answer and updates to the new date on historyChanged without disturbing other bureaus', () => {
    const initialQuestions = {
      'a:experian': { earlierResult: { disputes: [{ id: 'd1', sentDate: '2026-10-01' }] } },
      'a:equifax': { differentItem: { disputes: [{ id: 'u-eq', sentDate: '2026-10-05' }] } },
    };
    const initialDrafts = {
      'a:experian': { field: 'balance', reported: '$500', accurate: '$0', frivolousReason: '', earlierResult: 'verified' as const },
      'a:equifax': { field: '', reported: '', accurate: '', frivolousReason: '', differentItem: true },
    };

    const updated = applyHistoryQuestions(initialQuestions, initialDrafts, [{
      itemId: 'a',
      bureau: 'experian',
      kind: 'earlier_result',
      disputes: [{ id: 'd2', sentDate: '2026-11-05' }],
      historyChanged: true,
    }]);

    expect(updated.drafts['a:experian']).toEqual({
      field: 'balance', reported: '$500', accurate: '$0', frivolousReason: '', earlierResult: '',
    });
    expect(updated.questions['a:experian']).toEqual({
      earlierResult: { disputes: [{ id: 'd2', sentDate: '2026-11-05' }], historyChanged: true },
    });
    // Equifax question and answer remain untouched
    expect(updated.drafts['a:equifax']).toEqual(initialDrafts['a:equifax']);
    expect(updated.questions['a:equifax']).toEqual(initialQuestions['a:equifax']);

    // Pruning when equifax is deselected drops equifax and keeps experian
    expect(Object.keys(pruneRecordByKeys(updated.questions, new Set(['a:experian'])))).toEqual(['a:experian']);
    expect(Object.keys(pruneRecordByKeys(updated.drafts, new Set(['a:experian'])))).toEqual(['a:experian']);

    // Clearing history answers on round change clears earlierResult/differentItem but preserves wrongField
    const afterRound = clearHistoryAnswersFromDrafts(initialDrafts);
    expect(afterRound['a:experian']).toMatchObject({ field: 'balance', reported: '$500', accurate: '$0', earlierResult: '', differentItem: false });
    expect(afterRound['a:equifax']).toBeUndefined();
  });
});
