// @vitest-environment node

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const settingsServiceMock = vi.hoisted(() => ({
  getSetting: vi.fn(),
  setSetting: vi.fn(),
  deleteSetting: vi.fn(),
}));

vi.mock('@/lib/settings-service', () => settingsServiceMock);

import {
  COMPANY_ADDRESS_SETTING,
  COMPANY_PHONE_SETTING,
  getCompanyDetails,
  saveCompanyDetails,
} from '@/lib/company-details';

describe('company-details loader precedence', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('COMPANY_ADDRESS', '');
    vi.stubEnv('COMPANY_PHONE', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('prefers saved database values over environment variables', async () => {
    vi.stubEnv('COMPANY_ADDRESS', '999 Env Blvd');
    vi.stubEnv('COMPANY_PHONE', '(555) 000-0000');
    settingsServiceMock.getSetting.mockImplementation(async (key: string) => {
      if (key === COMPANY_ADDRESS_SETTING) return '100 Main St\nNew York, NY 10001';
      if (key === COMPANY_PHONE_SETTING) return '(212) 555-0199';
      return null;
    });

    await expect(getCompanyDetails()).resolves.toEqual({
      address: '100 Main St\nNew York, NY 10001',
      phone: '(212) 555-0199',
    });
  });

  it('falls back to COMPANY_ADDRESS and COMPANY_PHONE env vars when not saved in the database', async () => {
    vi.stubEnv('COMPANY_ADDRESS', '250 Env Ave, Albany, NY 12207');
    vi.stubEnv('COMPANY_PHONE', '(518) 555-0142');
    settingsServiceMock.getSetting.mockResolvedValue(null);

    await expect(getCompanyDetails()).resolves.toEqual({
      address: '250 Env Ave, Albany, NY 12207',
      phone: '(518) 555-0142',
    });
  });

  it('falls back per field when only one value is saved', async () => {
    vi.stubEnv('COMPANY_ADDRESS', '250 Env Ave');
    vi.stubEnv('COMPANY_PHONE', '(518) 555-0142');
    settingsServiceMock.getSetting.mockImplementation(async (key: string) => (
      key === COMPANY_ADDRESS_SETTING ? '100 Saved Way' : ''
    ));

    await expect(getCompanyDetails()).resolves.toEqual({
      address: '100 Saved Way',
      phone: '(518) 555-0142',
    });
  });

  it('returns blank strings when neither saved nor in env, never inventing a value', async () => {
    settingsServiceMock.getSetting.mockResolvedValue(null);

    await expect(getCompanyDetails()).resolves.toEqual({
      address: '',
      phone: '',
    });
  });
});

describe('saveCompanyDetails', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('saves non-empty values as non-secret company settings', async () => {
    const executor = {} as never;
    await saveCompanyDetails(
      { address: '100 Main St\nNew York, NY 10001', phone: '(212) 555-0199' },
      'admin-1',
      executor,
    );

    expect(settingsServiceMock.setSetting).toHaveBeenCalledWith(
      COMPANY_ADDRESS_SETTING,
      '100 Main St\nNew York, NY 10001',
      'string',
      'company',
      expect.any(String),
      false,
      'admin-1',
      executor,
    );
    expect(settingsServiceMock.setSetting).toHaveBeenCalledWith(
      COMPANY_PHONE_SETTING,
      '(212) 555-0199',
      'string',
      'company',
      expect.any(String),
      false,
      'admin-1',
      executor,
    );
    expect(settingsServiceMock.deleteSetting).not.toHaveBeenCalled();
  });

  it('deletes a setting when cleared to blank', async () => {
    const executor = {} as never;
    await saveCompanyDetails({ address: '', phone: '' }, 'admin-1', executor);

    expect(settingsServiceMock.deleteSetting).toHaveBeenCalledWith(COMPANY_ADDRESS_SETTING, executor);
    expect(settingsServiceMock.deleteSetting).toHaveBeenCalledWith(COMPANY_PHONE_SETTING, executor);
    expect(settingsServiceMock.setSetting).not.toHaveBeenCalled();
  });
});
