vi.mock('@/lib/client-workspace/client-active', () => import('@/__tests__/fixtures/client-active-open'));
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
const requireCapabilityMock = vi.hoisted(() => vi.fn());
const findCreditorAddressMock = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/creditor-address-store', () => ({ findCreditorAddress: findCreditorAddressMock }));
vi.mock('@/lib/ai-letter-generator', () => ({
  DISPUTE_REASON_CODES: [],
  generateUniqueDisputeLetter: vi.fn(),
  generateMultiItemDisputeLetter: vi.fn(),
}));

const BASE = {
  clientId: 'client-1',
  bureau: 'experian',
  reasonCodes: ['verification_required'],
  targetRecipient: 'collector',
  methodology: 'debt_validation',
  recipientName: 'Acme Collections',
};

function request(url: string, body: Record<string, unknown>) {
  return new NextRequest(`http://localhost${url}`, { method: 'POST', body: JSON.stringify(body) });
}

describe('non-bureau recipient address', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue({ id: 'admin-1', email: 'admin@example.com', role: 'super_admin' });
  });

  it('refuses generate-letter with RECIPIENT_ADDRESS_REQUIRED when no address resolves', async () => {
    findCreditorAddressMock.mockResolvedValue(null);
    const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');

    const response = await POST(request('/api/workspace/disputes/generate-letter', BASE));

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'RECIPIENT_ADDRESS_REQUIRED' });
    expect(findCreditorAddressMock).toHaveBeenCalledWith('Acme Collections', 'collector');
  }, 30000);

  it('refuses an inline address with an invalid state or ZIP', async () => {
    findCreditorAddressMock.mockResolvedValue(null);
    const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');

    const response = await POST(request('/api/workspace/disputes/generate-letter', {
      ...BASE,
      recipientAddress: { street: '1 Main St', city: 'Albany', state: 'ZZ', zip: '1234' },
    }));

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'RECIPIENT_ADDRESS_REQUIRED' });
  }, 30000);

  it('refuses dispute creation with RECIPIENT_ADDRESS_REQUIRED when no address resolves', async () => {
    findCreditorAddressMock.mockResolvedValue(null);
    const { POST } = await import('@/app/api/workspace/disputes/route');

    const response = await POST(request('/api/workspace/disputes', {
      ...BASE,
      disputeReason: 'Please validate this debt',
      itemKind: 'personal_info',
      itemId: 'item-1',
    }));

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'RECIPIENT_ADDRESS_REQUIRED' });
  }, 30000);
});
