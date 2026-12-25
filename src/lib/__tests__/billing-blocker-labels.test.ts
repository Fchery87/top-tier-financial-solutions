import { describe, expect, it } from 'vitest';
import { describeBlocker } from '@/lib/billing-readiness';
import { COMPLIANCE_GATE_CHECKS } from '@/lib/compliance-gate';

describe('compliance gate blocker wording', () => {
  it('uses the Overview labels, never the internal check names', () => {
    const message = describeBlocker({ kind: 'compliance_gate', blockingChecks: COMPLIANCE_GATE_CHECKS.map((check) => check.key) });
    for (const check of COMPLIANCE_GATE_CHECKS) {
      expect(message).toContain(check.label);
      expect(message).not.toContain(check.key);
    }
  });
});
