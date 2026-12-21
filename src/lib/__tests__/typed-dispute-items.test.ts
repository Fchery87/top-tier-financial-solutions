import { describe, expect, it } from 'vitest';
import { normalizeTypedDisputeItem, typedDisputeItemSchema } from '@/lib/typed-dispute-items';
import { getAllSecondaryBureaus, getSecondaryBureau } from '@/lib/secondary-bureaus';

describe('typed dispute items', () => {
  it('accepts Round-0 personal information and inquiry selections', () => {
    expect(typedDisputeItemSchema.parse({ item_kind: 'personal_info', item_id: 'pi-1', bureau: 'experian', reason_code: 'inaccurate_reporting', reason_text: 'Incorrect address' })).toMatchObject({ item_kind: 'personal_info', item_id: 'pi-1' });
    expect(typedDisputeItemSchema.parse({ item_kind: 'inquiry', item_id: 'inq-1', bureau: 'transunion', reason_code: 'unauthorized_inquiry', reason_text: 'No permissible purpose' })).toMatchObject({ item_kind: 'inquiry' });
  });

  it('normalizes the existing tradeline cycle entry', () => {
    expect(normalizeTypedDisputeItem({ negativeItemId: 'item-1', bureaus: ['equifax'], reasonCode: 'wrong_balance', reasonText: 'Wrong balance' })).toMatchObject({ item_kind: 'tradeline', item_id: 'item-1', bureau: 'equifax' });
  });

  it('resolves all seven secondary bureau addresses from the canonical config', () => {
    const bureaus = getAllSecondaryBureaus();
    expect(bureaus).toHaveLength(7);
    for (const bureau of bureaus) expect(getSecondaryBureau(bureau.id)?.address.trim()).toBeTruthy();
  });
});
