import { describe, expect, it } from 'vitest';
import { canTransition } from '@/lib/deletion-charge-status';

describe('deletion charge transitions', () => {
  it.each([
    ['detected', 'verified'], ['detected', 'rejected'], ['needs_review', 'verified'], ['needs_review', 'rejected'],
    ['verified', 'invoiced'], ['verified', 'rejected'], ['invoiced', 'verified'], ['invoiced', 'reversed'],
    ['verified', 'waived'], ['detected', 'needs_review'],
  ] as const)('allows %s -> %s', (from, to) => {
    expect(canTransition(from, to)).toBe(true);
  });

  it.each([
    ['detected', 'invoiced'], ['needs_review', 'invoiced'], ['rejected', 'verified'], ['reversed', 'invoiced'],
    ['invoiced', 'rejected'], ['waived', 'invoiced'], ['reversed', 'verified'],
  ] as const)('refuses %s -> %s', (from, to) => {
    expect(canTransition(from, to)).toBe(false);
  });
});
