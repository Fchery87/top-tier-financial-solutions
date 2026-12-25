import { describe, expect, it } from 'vitest';
import { decideAddToRound, parseSelection, removeFromRound, selectionEntrySchema, trayCounts, type SelectionEntry } from '@/lib/next-round';

const now = new Date('2026-12-01T12:00:00Z');
const item = { id: 'n-1', disposition: 'disputable' as const, onTransunion: true, onExperian: true, onEquifax: false };
const base = { item, bureaus: ['transunion', 'experian'] as const, reasonCode: 'not_mine', reasonText: 'Not my account', evidenceDocumentIds: [], existingSelection: [] as SelectionEntry[], openDisputes: [], actorUserId: 'u-1', now };
const entry = (negativeItemId: string, bureaus: SelectionEntry['bureaus']): SelectionEntry => ({ negativeItemId, bureaus, reasonCode: 'x', reasonText: 'x', evidenceDocumentIds: [], addedById: 'u-1', addedAt: now.toISOString() });

describe('decideAddToRound', () => {
  it('adds the item for each requested bureau', () => {
    const result = decideAddToRound({ ...base, bureaus: [...base.bureaus] });
    expect(result).toMatchObject({ ok: true, added: ['transunion', 'experian'], refused: [] });
    if (result.ok) expect(result.selection).toEqual([expect.objectContaining({ negativeItemId: 'n-1', bureaus: ['transunion', 'experian'], addedAt: now.toISOString() })]);
  });

  it('refuses a not-disputing item', () => {
    expect(decideAddToRound({ ...base, bureaus: [...base.bureaus], item: { ...item, disposition: 'not_disputing' } })).toMatchObject({ ok: false, code: 'NOT_DISPUTABLE' });
  });

  it('refuses when no bureau is chosen or none reports the item', () => {
    expect(decideAddToRound({ ...base, bureaus: [] })).toMatchObject({ ok: false, code: 'NO_BUREAUS' });
    expect(decideAddToRound({ ...base, bureaus: ['equifax'] })).toMatchObject({ ok: false, code: 'NO_BUREAUS' });
  });

  it('adds the allowed bureaus and reports the refused ones', () => {
    const result = decideAddToRound({
      ...base,
      bureaus: ['transunion', 'experian', 'equifax'],
      openDisputes: [{ negativeItemId: 'n-1', bureau: 'transunion', status: 'sent' }],
    });
    expect(result).toMatchObject({ ok: true, added: ['experian'], refused: [{ bureau: 'transunion', code: 'OPEN_DISPUTE' }, { bureau: 'equifax', code: 'NO_BUREAUS' }] });
  });

  it('does not count closed disputes as open', () => {
    const result = decideAddToRound({ ...base, bureaus: ['transunion'], openDisputes: [{ negativeItemId: 'n-1', bureau: 'transunion', status: 'responded' }] });
    expect(result).toMatchObject({ ok: true, added: ['transunion'] });
  });

  it.each([
    ['company letter', { escalationPath: 'creditor' }],
    ['CFPB complaint', { escalationPath: 'cfpb' }],
    ['CFPB complaint named only by its policy decision', { escalationPath: 'bureau', policyDecision: JSON.stringify({ targetRecipient: 'cfpb' }) }],
  ])('does not let an open %s block a bureau round', (_label, recipient) => {
    const result = decideAddToRound({ ...base, bureaus: ['experian'], openDisputes: [{ negativeItemId: 'n-1', bureau: 'experian', status: 'sent', ...recipient }] });
    expect(result).toMatchObject({ ok: true, added: ['experian'], refused: [] });
  });

  it('ignores open disputes on other items', () => {
    const result = decideAddToRound({ ...base, bureaus: ['transunion'], openDisputes: [{ negativeItemId: 'n-2', bureau: 'transunion', status: 'sent' }] });
    expect(result).toMatchObject({ ok: true, added: ['transunion'] });
  });

  it('refuses bureaus already in the round, and merges new bureaus into the existing entry', () => {
    expect(decideAddToRound({ ...base, bureaus: ['transunion'], existingSelection: [entry('n-1', ['transunion'])] })).toMatchObject({ ok: false, code: 'ALREADY_IN_ROUND' });
    const merged = decideAddToRound({ ...base, bureaus: ['transunion', 'experian'], existingSelection: [entry('n-1', ['transunion'])] });
    expect(merged.ok && merged.selection).toEqual([expect.objectContaining({ negativeItemId: 'n-1', bureaus: ['transunion', 'experian'] })]);
  });

  it('reports the single refusal code when everything is refused for one reason', () => {
    const result = decideAddToRound({ ...base, bureaus: ['transunion'], openDisputes: [{ negativeItemId: 'n-1', bureau: 'transunion', status: 'in_progress' }] });
    expect(result).toMatchObject({ ok: false, code: 'OPEN_DISPUTE' });
  });

  it('uses the first refusal in bureau order when all are refused for different reasons', () => {
    const result = decideAddToRound({
      ...base,
      bureaus: ['equifax', 'transunion', 'experian'],
      existingSelection: [entry('n-1', ['experian'])],
      openDisputes: [{ negativeItemId: 'n-1', bureau: 'transunion', status: 'draft' }],
    });
    expect(result).toEqual({
      ok: false,
      code: 'OPEN_DISPUTE',
      error: expect.any(String),
      refused: [{ bureau: 'transunion', code: 'OPEN_DISPUTE' }, { bureau: 'experian', code: 'ALREADY_IN_ROUND' }, { bureau: 'equifax', code: 'NO_BUREAUS' }],
    });
  });
});

describe('selection helpers', () => {
  it('drops invalid stored entries', () => {
    expect(parseSelection(JSON.stringify([entry('n-1', ['experian']), { nope: true }]))).toHaveLength(1);
    expect(parseSelection('not json')).toEqual([]);
    expect(parseSelection('{"a":1}')).toEqual([]);
  });
  it('validates entries with the schema', () => {
    expect(selectionEntrySchema.safeParse(entry('n-1', ['experian'])).success).toBe(true);
    expect(selectionEntrySchema.safeParse({ ...entry('n-1', ['experian']), bureaus: [] }).success).toBe(false);
    expect(selectionEntrySchema.safeParse({ ...entry('n-1', ['experian']), reasonCode: '' }).success).toBe(false);
    expect(selectionEntrySchema.safeParse('item-1').success).toBe(false);
  });
  it('removes one bureau or the whole item', () => {
    const selection = [entry('n-1', ['transunion', 'experian']), entry('n-2', ['equifax'])];
    expect(removeFromRound(selection, 'n-1', ['experian'])).toEqual([entry('n-1', ['transunion']), entry('n-2', ['equifax'])]);
    expect(removeFromRound(selection, 'n-1', null)).toEqual([entry('n-2', ['equifax'])]);
    expect(removeFromRound([entry('n-1', ['experian'])], 'n-1', ['experian'])).toEqual([]);
  });
  it('counts items and distinct bureau letters', () => {
    expect(trayCounts([entry('n-1', ['transunion', 'experian']), entry('n-2', ['experian'])])).toEqual({ items: 2, letters: 2 });
    expect(trayCounts([])).toEqual({ items: 0, letters: 0 });
  });
});
