import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// Letter and wizard readers see staff-corrected values, so they must not read negative items raw.
const LETTER_PATHS = [
  'src/app/api/workspace/disputes/generate-letter/route.ts',
  'src/app/api/workspace/disputes/[id]/letter/rewrite/route.ts',
  'src/app/api/workspace/disputes/[id]/quick-redispute/route.ts',
  'src/app/api/workspace/disputes/triage/route.ts',
  'src/app/api/workspace/disputes/auto-select/route.ts',
  'src/app/api/workspace/disputes/analyze-items/route.ts',
  'src/lib/dispute-escalation-runner.ts',
  // The dispute wizard and Disputes tab read their items from this loader.
  'src/lib/client-workspace/loaders.ts',
];

// These read the linked account too; it must come through the same effective loader.
const ACCOUNT_READING_PATHS = [
  'src/app/api/workspace/disputes/triage/route.ts',
  'src/app/api/workspace/disputes/auto-select/route.ts',
  'src/app/api/workspace/disputes/analyze-items/route.ts',
  'src/lib/dispute-escalation-runner.ts',
];

const read = (file: string) => readFileSync(path.join(process.cwd(), file), 'utf8');

describe('letter and wizard paths', () => {
  it.each(LETTER_PATHS)('%s reads negative items only through loadEffectiveNegativeItems', (file) => {
    const source = read(file);
    expect(source).not.toMatch(/\.from\(negativeItems\)/);
    expect(source).toContain('loadEffectiveNegativeItems');
  });

  it.each(ACCOUNT_READING_PATHS)('%s reads credit accounts only through the effective loader', (file) => {
    const source = read(file);
    expect(source).not.toMatch(/\.from\(creditAccounts\)/);
    expect(source).not.toMatch(/Join\(creditAccounts/);
  });

  it.each(['src/lib/cross-bureau-loader.ts', 'src/lib/item-timeline-loader.ts'])('%s applies credit account corrections for letter findings', (file) => {
    expect(read(file)).toContain('withLiveCorrections');
  });

  it('keeps deletion matching on the original parsed rows', () => {
    const source = read('src/lib/deletion-detection.ts');
    expect(source).not.toMatch(/loadEffective|withLiveCorrections|applyCorrections/);
  });
});
