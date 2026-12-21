import { describe, expect, it } from 'vitest';
import { bureauGrid } from '@/lib/disputes/item-analysis';

const raw = JSON.stringify({ experian: { '2026-01': '60' }, equifax: { '2026-01': 'OK' } });

describe('bureauGrid', () => {
  it('reads the item\'s own bureau', () => {
    expect(bureauGrid(raw, 'experian')).toEqual({ '2026-01': '60' });
    expect(bureauGrid(raw, 'transunion')).toBeNull();
  });

  it('reads the letter bureau for a legacy combined item, or any bureau when none is given', () => {
    expect(bureauGrid(raw, 'combined', 'equifax')).toEqual({ '2026-01': 'OK' });
    expect(bureauGrid(raw, 'combined', 'transunion')).toBeNull();
    expect(bureauGrid(raw, 'combined')).toEqual({ '2026-01': '60' });
  });
});
