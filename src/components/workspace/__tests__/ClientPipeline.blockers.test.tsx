import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { complianceCheckLabel } from '@/lib/compliance-gate';

describe('pipeline refusal wording', () => {
  it('names checks by their labels', () => {
    expect(complianceCheckLabel('cancellation_window_complete')).toBe('Cancellation window complete');
    expect(complianceCheckLabel('some_new_check')).toBe('some new check');
    expect(readFileSync('src/components/workspace/ClientPipeline.tsx', 'utf8')).toContain('blocking_checks.map(complianceCheckLabel)');
  });
});
