import { getSettingWithDefault } from '@/lib/settings-service';
import { DEFAULT_NOTICE_HOLD_DAYS, HOLD_DAYS_MIN } from '@/lib/payments/hold';

export const PAYMENTS_ENABLED_KEY = 'payments_enabled';
export const PAYMENTS_HOLD_DAYS_KEY = 'payments_notice_hold_days';
export const PAYMENTS_PAYEE_NAME_KEY = 'payments_payee_name';

export type PaymentsConfig = { enabled: boolean; holdDays: number; payeeName: string };

/** Off until the owner turns it on after legal review. The hold can be longer than 10 days, never shorter. */
export async function getPaymentsConfig(): Promise<PaymentsConfig> {
  const [enabled, holdDays, payeeName] = await Promise.all([
    getSettingWithDefault<unknown>(PAYMENTS_ENABLED_KEY, false),
    getSettingWithDefault<unknown>(PAYMENTS_HOLD_DAYS_KEY, DEFAULT_NOTICE_HOLD_DAYS),
    getSettingWithDefault<unknown>(PAYMENTS_PAYEE_NAME_KEY, ''),
  ]);
  return {
    enabled: enabled === true,
    holdDays: typeof holdDays === 'number' && Number.isInteger(holdDays) && holdDays >= HOLD_DAYS_MIN ? holdDays : DEFAULT_NOTICE_HOLD_DAYS,
    payeeName: typeof payeeName === 'string' ? payeeName.trim() : '',
  };
}
