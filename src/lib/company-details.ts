import { db } from '@/db/client';
import {
  deleteSetting,
  getSetting,
  setSetting,
  type SettingsMutationExecutor,
} from '@/lib/settings-service';

export const COMPANY_ADDRESS_SETTING = 'company.address';
export const COMPANY_PHONE_SETTING = 'company.phone';
const COMPANY_CATEGORY = 'company';

export interface CompanyDetails {
  address: string;
  phone: string;
}

export function isCompanySettingKey(key: string): boolean {
  return key.trim().toLowerCase().startsWith('company.');
}

function resolveField(saved: unknown, envValue: string | undefined): string {
  if (typeof saved === 'string' && saved.trim() !== '') {
    return saved.trim();
  }
  if (typeof envValue === 'string' && envValue.trim() !== '') {
    return envValue.trim();
  }
  return '';
}

/**
 * Loads company mailing address and phone number.
 * Saved database values win; otherwise env vars COMPANY_ADDRESS / COMPANY_PHONE; otherwise blank.
 */
export async function getCompanyDetails(): Promise<CompanyDetails> {
  const [savedAddress, savedPhone] = await Promise.all([
    getSetting(COMPANY_ADDRESS_SETTING),
    getSetting(COMPANY_PHONE_SETTING),
  ]);

  return {
    address: resolveField(savedAddress, process.env.COMPANY_ADDRESS),
    phone: resolveField(savedPhone, process.env.COMPANY_PHONE),
  };
}

/**
 * Saves or clears company details in system_settings. Blank strings clear the stored setting.
 */
export async function saveCompanyDetails(
  updates: Partial<CompanyDetails>,
  userId?: string,
  executor: SettingsMutationExecutor = db,
): Promise<void> {
  if (updates.address !== undefined) {
    const trimmed = updates.address.trim();
    if (trimmed === '') {
      await deleteSetting(COMPANY_ADDRESS_SETTING, executor);
    } else {
      await setSetting(
        COMPANY_ADDRESS_SETTING,
        trimmed,
        'string',
        COMPANY_CATEGORY,
        'Company mailing address shown on client agreements and emails',
        false,
        userId,
        executor,
      );
    }
  }

  if (updates.phone !== undefined) {
    const trimmed = updates.phone.trim();
    if (trimmed === '') {
      await deleteSetting(COMPANY_PHONE_SETTING, executor);
    } else {
      await setSetting(
        COMPANY_PHONE_SETTING,
        trimmed,
        'string',
        COMPANY_CATEGORY,
        'Company phone number shown on client agreements and emails',
        false,
        userId,
        executor,
      );
    }
  }
}
