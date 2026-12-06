import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// Letter and wizard readers see staff-corrected values, so they must not read negative items raw.
const LETTER_PATHS = [
  'src/app/api/workspace/disputes/route.ts',
  'src/app/api/workspace/disputes/generate-letter/route.ts',
  'src/app/api/workspace/disputes/[id]/letter/rewrite/route.ts',
  'src/app/api/workspace/disputes/[id]/quick-redispute/route.ts',
  'src/app/api/workspace/disputes/triage/route.ts',
  'src/app/api/workspace/disputes/auto-select/route.ts',
  'src/app/api/workspace/disputes/analyze-items/route.ts',
  'src/lib/dispute-escalation-runner.ts',
  'src/lib/letter-findings.ts',
  // The dispute wizard and Disputes tab read their items from this loader.
  'src/lib/client-workspace/loaders.ts',
];

// These also read credit accounts; those must come through the effective loader too.
const ACCOUNT_READING_PATHS = [
  'src/app/api/workspace/disputes/triage/route.ts',
  'src/app/api/workspace/disputes/auto-select/route.ts',
  'src/app/api/workspace/disputes/analyze-items/route.ts',
  'src/lib/dispute-escalation-runner.ts',
  'src/lib/letter-findings.ts',
];

/** A raw read: a select from or join on the table, or the relational query API. */
const rawRead = (table: string) => new RegExp(`(from|Join)\\(\\s*${table}\\b|query\\.${table}\\b`);

const read = (file: string) => readFileSync(path.join(process.cwd(), file), 'utf8');

describe('raw read detection', () => {
  it.each([
    '.from(negativeItems)',
    '.from( negativeItems )',
    '.leftJoin(negativeItems, eq(a, b))',
    '.innerJoin(\n      negativeItems,',
    'db.query.negativeItems.findFirst()',
  ])('catches %j', (source) => {
    expect(source).toMatch(rawRead('negativeItems'));
  });

  it('does not mistake a type reference or a column for a raw read', () => {
    expect('typeof negativeItems.$inferSelect; eq(negativeItems.id, id); negativeItemsResult').not.toMatch(rawRead('negativeItems'));
  });
});

describe('letter and wizard paths', () => {
  // loadClientNegativeItems is loadEffectiveNegativeItems narrowed to the client's own items.
  it.each(LETTER_PATHS)('%s reads negative items only through loadEffectiveNegativeItems', (file) => {
    const source = read(file);
    expect(source).not.toMatch(rawRead('negativeItems'));
    expect(source).toMatch(/load(Effective|Client)NegativeItems/);
  });

  it.each(ACCOUNT_READING_PATHS)('%s reads credit accounts only through the effective loader', (file) => {
    expect(read(file)).not.toMatch(rawRead('creditAccounts'));
  });

  it.each(['src/lib/cross-bureau-loader.ts', 'src/lib/item-timeline-loader.ts'])('%s applies credit account corrections for letter findings', (file) => {
    expect(read(file)).toContain('withLiveCorrections');
  });

  it('keeps deletion matching on the original parsed rows', () => {
    const source = read('src/lib/deletion-detection.ts');
    expect(source).not.toMatch(/loadEffective|withLiveCorrections|applyCorrections/);
  });
});
