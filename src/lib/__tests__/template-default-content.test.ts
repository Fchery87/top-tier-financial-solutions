import { describe, expect, it } from 'vitest';
import { EMBEDDED_STRATEGIES_CONFIG } from '@/lib/dispute-strategies-embedded';
import { buildNonBureauFallbackBody } from '@/lib/letter-rendering/non-bureau-letter';

describe('the collector validation template', () => {
  const body = buildNonBureauFallbackBody({ methodology: 'debt_validation', clientName: 'Jane Client', items: [{ creditorName: 'Alpha Collections', itemType: 'collection' }] });

  it.each([/itemized/i, /name and address of the original creditor/i, /authority to collect/i])('asks for %s', (request) => {
    expect(body).toMatch(request);
  });

  it('says nothing about the 30-day window and demands nothing of a bureau', () => {
    expect(body).not.toMatch(/30|thirty|days|window|reinvestigat|method of verification|1681/i);
    expect(body).toContain('I request validation');
  });
});

describe('the goodwill strategy', () => {
  it('does not list paid collections', () => {
    expect(EMBEDDED_STRATEGIES_CONFIG.methodologies.goodwill.best_for).toEqual(['Single late payment on otherwise perfect history', 'Hardship circumstances', 'Long-term customer relationships']);
  });
});
