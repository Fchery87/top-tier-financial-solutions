import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const runDisputeEscalationAutomationMock = vi.hoisted(() => vi.fn());
const writeDisputeEscalationFailureMock = vi.hoisted(() => vi.fn());
const dbMock = vi.hoisted(() => ({ transaction: vi.fn() }));

vi.mock('@/lib/letter-findings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/letter-findings')>()),
  loadLetterFindings: async () => [],
}));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/dispute-escalation-runner', () => ({
  runDisputeEscalationAutomation: runDisputeEscalationAutomationMock,
  writeDisputeEscalationFailure: writeDisputeEscalationFailureMock,
}));

describe('POST /api/workspace/automation/dispute-escalations/run', () => {
  beforeEach(() => vi.resetAllMocks());

  it('denies a staff-equivalent request without settings:write', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const { POST } = await import('@/app/api/workspace/automation/dispute-escalations/run/route');

    const response = await POST(new NextRequest('http://localhost/api/workspace/automation/dispute-escalations/run', {
      method: 'POST',
      body: JSON.stringify({ dryRun: true }),
    }));

    expect(response.status).toBe(403);
    expect(requireCapabilityMock).toHaveBeenCalledWith('settings:write');
    expect(runDisputeEscalationAutomationMock).not.toHaveBeenCalled();
  });

  const run = async (body: string) => {
    requireCapabilityMock.mockResolvedValue({ id: 'admin-1' });
    runDisputeEscalationAutomationMock.mockResolvedValue({ success: true });
    const { POST } = await import('@/app/api/workspace/automation/dispute-escalations/run/route');
    return POST(new NextRequest('http://localhost/api/workspace/automation/dispute-escalations/run', { method: 'POST', body }));
  };

  it.each(['null', '', '{"dryRun":', '{}', '[]', '{"dryRun":"false"}', '{"dryRun":0}', '{"dry_run":false}', '{"dryRun":false,"extra":1}'])('refuses %j without starting a run', async (body) => {
    const response = await run(body);

    expect(response.status).toBe(400);
    expect(runDisputeEscalationAutomationMock).not.toHaveBeenCalled();
    expect(writeDisputeEscalationFailureMock).not.toHaveBeenCalled();
  });

  it.each([true, false])('runs with an explicit dryRun %s', async (dryRun) => {
    expect((await run(JSON.stringify({ dryRun }))).status).toBe(200);
    expect(runDisputeEscalationAutomationMock).toHaveBeenCalledWith({ dryRun });
  });
});
