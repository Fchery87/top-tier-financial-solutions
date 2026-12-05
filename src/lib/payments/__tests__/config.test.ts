import { beforeEach, describe, expect, it, vi } from 'vitest';

const settings = vi.hoisted(() => ({ getSettingWithDefault: vi.fn() }));
vi.mock('@/lib/settings-service', () => settings);

import { getPaymentsConfig } from '@/lib/payments/config';

function stub(values: Record<string, unknown>) {
  settings.getSettingWithDefault.mockImplementation(async (key: string, fallback: unknown) => (key in values ? values[key] : fallback));
}

describe('getPaymentsConfig', () => {
  beforeEach(() => vi.resetAllMocks());

  it('is off, with a 10 day hold and no payee, by default', async () => {
    stub({});
    expect(await getPaymentsConfig()).toEqual({ enabled: false, holdDays: 10, payeeName: '' });
  });
  it('turns on only for a real true', async () => {
    stub({ payments_enabled: 'true' });
    expect((await getPaymentsConfig()).enabled).toBe(false);
    stub({ payments_enabled: true });
    expect((await getPaymentsConfig()).enabled).toBe(true);
  });
  it('never allows a hold shorter than 10 days or a non-number', async () => {
    stub({ payments_notice_hold_days: 3 });
    expect((await getPaymentsConfig()).holdDays).toBe(10);
    stub({ payments_notice_hold_days: 'soon' });
    expect((await getPaymentsConfig()).holdDays).toBe(10);
    stub({ payments_notice_hold_days: 14 });
    expect((await getPaymentsConfig()).holdDays).toBe(14);
  });
  it('trims the payee name', async () => {
    stub({ payments_payee_name: '  Top Tier Financial Solutions  ' });
    expect((await getPaymentsConfig()).payeeName).toBe('Top Tier Financial Solutions');
  });
});
