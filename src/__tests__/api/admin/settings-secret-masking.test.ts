import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

import { adminUser } from '@/__tests__/fixtures/capability';

const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
const requireCapabilityMock = vi.hoisted(() => vi.fn());
const getSettingsByCategoryMock = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/admin-activity', () => ({ recordAdminActivity: vi.fn() }));
vi.mock('@/lib/settings-service', () => ({
  deleteSetting: vi.fn(),
  getSettingsByCategory: getSettingsByCategoryMock,
  setSetting: vi.fn(),
}));

const CIPHERTEXT = 'v3:test:aabbcc:ddeeff:112233';

const rows = [
  { id: '1', settingKey: 'payments.webhook_secret', settingValue: CIPHERTEXT, settingType: 'string', category: 'payments', isSecret: true },
  { id: '2', settingKey: 'llm.api_key', settingValue: 'legacy-plaintext-key', settingType: 'string', category: 'llm', isSecret: false },
  { id: '3', settingKey: 'site.name', settingValue: 'Top Tier', settingType: 'string', category: 'general', isSecret: false },
];

describe('GET /api/workspace/settings secret masking', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue(adminUser);
  });

  it('omits settingValue (and ciphertext) on secret rows in the full listing', async () => {
    dbMock.select.mockReturnValue({ from: async () => rows });
    const { GET } = await import('@/app/api/workspace/settings/route');

    const response = await GET(new NextRequest('http://localhost/api/workspace/settings'));
    const text = await response.text();
    const { settings } = JSON.parse(text) as { settings: Array<Record<string, unknown>> };

    expect(text).not.toContain(CIPHERTEXT);
    expect(text).not.toContain('legacy-plaintext-key');
    expect(settings[0]).not.toHaveProperty('settingValue');
    expect(settings[1]).not.toHaveProperty('settingValue');
    expect(settings[2]).toMatchObject({ settingValue: 'Top Tier', parsedValue: 'Top Tier' });
  });

  it('preserves the placeholder when the service already masked secret rows', async () => {
    getSettingsByCategoryMock.mockResolvedValue([
      { id: '1', settingKey: 'payments.webhook_secret', settingType: 'string', category: 'payments', isSecret: true, parsedValue: '***********' },
      { ...rows[2], parsedValue: 'Top Tier' },
    ]);
    const { GET } = await import('@/app/api/workspace/settings/route');

    const response = await GET(new NextRequest('http://localhost/api/workspace/settings?category=payments'));
    const { settings } = (await response.json()) as { settings: Array<Record<string, unknown>> };

    expect(settings[0].parsedValue).toBe('***********');
    expect(settings[0]).not.toHaveProperty('settingValue');
  });

  it('masks a secret row that has no settingValue but a plaintext parsedValue', async () => {
    getSettingsByCategoryMock.mockResolvedValue([
      { id: '1', settingKey: 'payments.webhook_secret', settingType: 'string', category: 'payments', isSecret: true, parsedValue: 'plain-secret' },
    ]);
    const { GET } = await import('@/app/api/workspace/settings/route');

    const response = await GET(new NextRequest('http://localhost/api/workspace/settings?category=payments'));
    const text = await response.text();

    expect(text).not.toContain('plain-secret');
  });

  it('omits settingValue on secret rows in a category listing', async () => {
    getSettingsByCategoryMock.mockResolvedValue([
      { ...rows[0], parsedValue: 'decrypted-should-not-leak' },
      { ...rows[2], parsedValue: 'Top Tier' },
    ]);
    const { GET } = await import('@/app/api/workspace/settings/route');

    const response = await GET(new NextRequest('http://localhost/api/workspace/settings?category=payments'));
    const text = await response.text();
    const { settings } = JSON.parse(text) as { settings: Array<Record<string, unknown>> };

    expect(text).not.toContain(CIPHERTEXT);
    expect(text).not.toContain('decrypted-should-not-leak');
    expect(settings[0]).not.toHaveProperty('settingValue');
    expect(settings[1]).toHaveProperty('settingValue', 'Top Tier');
  });
});
