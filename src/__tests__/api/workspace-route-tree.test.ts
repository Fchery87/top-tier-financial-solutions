// @vitest-environment node

import { existsSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

const appRoot = join(process.cwd(), 'src', 'app', 'api');
const canonicalRouteRoot = join(appRoot, 'workspace');
const legacyRouteRoot = join(appRoot, 'admin');

const expectedRoutePaths = `agreements/[id]/route.ts
agreements/route.ts
audit-reports/[id]/release/route.ts
automation/dispute-escalations/run/route.ts
automation/route.ts
billing/fee-schedules/[id]/route.ts
billing/fee-schedules/route.ts
billing/invoices/[id]/issue/route.ts
billing/invoices/[id]/payments/route.ts
billing/invoices/[id]/void/route.ts
billing/route.ts
client-outcome-analytics/route.ts
clients/[id]/agreements/route.ts
clients/[id]/audit-report/route.ts
clients/[id]/audit-reports/route.ts
clients/[id]/billing/route.ts
clients/[id]/compare-reports/route.ts
clients/[id]/corrections/route.ts
clients/[id]/deletion-charges/backfill/route.ts
clients/[id]/deletion-charges/detect/route.ts
clients/[id]/deletion-charges/letter/route.ts
clients/[id]/deletion-charges/route.ts
clients/[id]/documents/[documentId]/download/route.ts
clients/[id]/documents/[documentId]/review/route.ts
clients/[id]/documents/route.ts
clients/[id]/fee-terms/route.ts
clients/[id]/feed/route.ts
clients/[id]/held-findings/route.ts
clients/[id]/negative-items/[itemId]/disposition/route.ts
clients/[id]/negative-items/route.ts
clients/[id]/next-round/route.ts
clients/[id]/nudge/route.ts
clients/[id]/payments/attempts/[attemptId]/draft/route.ts
clients/[id]/payments/attempts/[attemptId]/route.ts
clients/[id]/payments/authorizations/[authId]/route.ts
clients/[id]/payments/collect/route.ts
clients/[id]/payments/route.ts
clients/[id]/portal-invite/route.ts
clients/[id]/requests/[requestId]/route.ts
clients/[id]/requests/route.ts
clients/[id]/round-invoices/route.ts
clients/[id]/route.ts
clients/[id]/scores/[entryId]/route.ts
clients/[id]/scores/route.ts
clients/[id]/secondary-bureau-freezes/letter/route.ts
clients/[id]/secondary-bureau-freezes/route.ts
clients/route.ts
credit-report-pulls/route.ts
credit-reports/[id]/parse/route.ts
credit-reports/[id]/parser-review/route.ts
credit-reports/[id]/route.ts
credit-reports/upload/route.ts
creditor-addresses/[id]/route.ts
creditor-addresses/route.ts
dashboard/calendar/route.ts
dashboard/pipeline/route.ts
dashboard/trends/route.ts
deletion-charges/[id]/reinsertion/route.ts
deletion-charges/[id]/route.ts
dispute-cycles/[id]/packets/route.ts
dispute-cycles/[id]/route.ts
dispute-cycles/route.ts
disputes/[id]/cfpb-eligibility/route.ts
disputes/[id]/cfpb-packet/pdf/route.ts
disputes/[id]/cfpb-packet/route.ts
disputes/[id]/letter/lint/route.ts
disputes/[id]/letter/revisions/[revisionId]/revert/route.ts
disputes/[id]/letter/rewrite/route.ts
disputes/[id]/letter/route.ts
disputes/[id]/packet/route.ts
disputes/[id]/quick-redispute/route.ts
disputes/[id]/route.ts
disputes/analyze-items/route.ts
disputes/auto-select/route.ts
disputes/discrepancies/route.ts
disputes/drafts/generate/route.ts
disputes/evidence/route.ts
disputes/evidence/upload/route.ts
disputes/generate-letter/route.ts
disputes/insights/creditor-strategies/route.ts
disputes/insights/route.ts
disputes/methodologies/route.ts
disputes/route.ts
disputes/triage/route.ts
email-automation-rules/[id]/route.ts
email-automation-rules/route.ts
email-templates/[id]/route.ts
email-templates/route.ts
evidence-packets/route.ts
leads/[id]/convert/route.ts
leads/[id]/route.ts
leads/route.ts
letter-library/[id]/route.ts
letter-library/route.ts
messages/attachments/route.ts
messages/route.ts
notes/[id]/route.ts
notes/route.ts
operator-analytics/route.ts
results/route.ts
search/route.ts
service-engagements/[id]/billing-facts/route.ts
service-engagements/[id]/compliance-gate/route.ts
service-engagements/route.ts
services-rendered-events/route.ts
set-role/route.ts
settings/company/route.ts
settings/llm/route.ts
settings/llm/test/route.ts
settings/route.ts
stats/route.ts
tasks/[id]/route.ts
tasks/route.ts
team/invite/[id]/route.ts
team/invite/route.ts
team/route.ts`.split('\n');

describe('workspace API route tree', () => {
  it('contains every canonical workspace handler and no physical admin handler tree', () => {
    expect(collectRoutePaths(canonicalRouteRoot)).toEqual(expectedRoutePaths);
    expect(existsSync(legacyRouteRoot)).toBe(false);
  });
});

function collectRoutePaths(root: string): string[] {
  if (!existsSync(root)) return [];

  const entries = readdirSync(root, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name === 'route.ts')
    // Normalize to POSIX separators so expectations hold on Windows too.
    .map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join('/'))
    .sort();
}
