// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const loadItemsMock = vi.hoisted(() => vi.fn());
const analyzeMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/server-logger', () => ({ logServerEvent: vi.fn() }));
vi.mock('@/lib/parser-review-gate', () => ({ requireLatestApprovedReportForClient: vi.fn(async () => ({ allowed: true })) }));
vi.mock('@/lib/letter-consumer-identity', () => ({ loadClientResidenceState: vi.fn(async () => 'NY') }));
vi.mock('@/lib/report-view/effective-items', () => ({ loadEffectiveNegativeItemsWithAccounts: loadItemsMock }));
vi.mock('@/lib/ai-letter-generator', () => ({
  analyzeNegativeItems: analyzeMock,
  getBestMethodologyForBatch: vi.fn(() => 'factual'),
  consolidateReasonCodes: vi.fn(() => []),
}));

const item = (id: string, clientId: string) => ({
  id, clientId, creditorName: 'Midland', originalCreditor: null, itemType: 'collection', amount: 100,
  dateReported: null, dateOfFirstDelinquency: null, bureauStatedRemovalDate: null, dateOfLastActivity: null,
  bureau: 'transunion', riskSeverity: 'high', account: null,
});

const post = (body: unknown) => new Request('http://localhost/api/workspace/disputes/analyze-items', {
  method: 'POST',
  body: JSON.stringify(body),
});

describe('POST /api/workspace/disputes/analyze-items scoping', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue({ id: 'staff-1', email: 's@example.com', role: 'staff' });
    analyzeMock.mockReturnValue([{ creditorName: 'Midland', confidence: 0.8, metro2Violations: [], fcraIssues: [], analysisNotes: '' }]);
  });

  it('returns 404 when any item belongs to another client, without analyzing anything', async () => {
    loadItemsMock.mockResolvedValue([item('i1', 'c1'), item('i2', 'other-client')]);
    const { POST } = await import('@/app/api/workspace/disputes/analyze-items/route');
    const response = await POST(post({ clientId: 'c1', itemIds: ['i1', 'i2'] }));
    expect(response.status).toBe(404);
    expect(analyzeMock).not.toHaveBeenCalled();
  });

  it('returns 404 when an item id does not exist', async () => {
    loadItemsMock.mockResolvedValue([item('i1', 'c1')]);
    const { POST } = await import('@/app/api/workspace/disputes/analyze-items/route');
    const response = await POST(post({ clientId: 'c1', itemIds: ['i1', 'missing'] }));
    expect(response.status).toBe(404);
    expect(analyzeMock).not.toHaveBeenCalled();
  });

  it('analyzes items that all belong to the client', async () => {
    loadItemsMock.mockResolvedValue([item('i1', 'c1')]);
    const { POST } = await import('@/app/api/workspace/disputes/analyze-items/route');
    const response = await POST(post({ clientId: 'c1', itemIds: ['i1', 'i1'] }));
    expect(response.status).toBe(200);
    expect(analyzeMock).toHaveBeenCalledTimes(1);
  });
});
