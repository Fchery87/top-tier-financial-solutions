import { describe, expect, it } from 'vitest';
import { decideCorrection, dispositionSchema, manualItemSchema } from '@/lib/report-view/correction-rules';

const base = { kind: 'credit_account' as const, field: 'creditor_name', currentLive: null, originalValue: 'MIDLND', rawValue: 'Midland Funding', reason: 'Parser misread' };

describe('decideCorrection', () => {
  it('accepts a first correction', () => {
    expect(decideCorrection(base)).toEqual({ ok: true, value: 'Midland Funding', supersede: false });
  });
  it('supersedes a live correction', () => {
    expect(decideCorrection({ ...base, currentLive: { correctedValue: 'Midland' } })).toEqual({ ok: true, value: 'Midland Funding', supersede: true });
  });
  it('allows reverting to the original while a correction is live', () => {
    expect(decideCorrection({ ...base, currentLive: { correctedValue: 'Midland' }, rawValue: 'MIDLND' })).toEqual({ ok: true, value: 'MIDLND', supersede: true });
  });
  it('refuses a change that changes nothing', () => {
    expect(decideCorrection({ ...base, rawValue: 'MIDLND' })).toMatchObject({ ok: false, code: 'NO_CHANGE' });
    expect(decideCorrection({ ...base, currentLive: { correctedValue: 'Midland' }, rawValue: 'Midland' })).toMatchObject({ ok: false, code: 'NO_CHANGE' });
  });
  it('treats an empty optional text value and null as the same', () => {
    const optional = { ...base, field: 'original_creditor', originalValue: null };
    expect(decideCorrection({ ...optional, rawValue: '' })).toMatchObject({ ok: false, code: 'NO_CHANGE' });
    expect(decideCorrection({ ...optional, originalValue: '', rawValue: null })).toMatchObject({ ok: false, code: 'NO_CHANGE' });
    expect(decideCorrection({ ...optional, currentLive: { correctedValue: '' }, rawValue: null })).toMatchObject({ ok: false, code: 'NO_CHANGE' });
  });
  it('refuses unknown or wrong-kind fields, bad values and missing reasons', () => {
    expect(decideCorrection({ ...base, field: 'payment_history' })).toMatchObject({ ok: false, code: 'FIELD_NOT_ALLOWED' });
    expect(decideCorrection({ ...base, field: 'constructor' })).toMatchObject({ ok: false, code: 'FIELD_NOT_ALLOWED' });
    expect(decideCorrection({ ...base, field: 'item_type', rawValue: 'collection' })).toMatchObject({ ok: false, code: 'FIELD_NOT_ALLOWED' });
    expect(decideCorrection({ ...base, field: 'date_opened', rawValue: 'March 2020' })).toMatchObject({ ok: false, code: 'INVALID_VALUE' });
    expect(decideCorrection({ ...base, field: 'balance', rawValue: '2147483648' })).toMatchObject({ ok: false, code: 'INVALID_VALUE' });
    expect(decideCorrection({ ...base, reason: '  ' })).toMatchObject({ ok: false, code: 'REASON_REQUIRED' });
  });
  it('checks the field before the value', () => {
    expect(decideCorrection({ ...base, field: 'item_type', rawValue: 'not-a-type' })).toMatchObject({ ok: false, code: 'FIELD_NOT_ALLOWED' });
  });
  it('accepts a 500 character reason and refuses 501', () => {
    expect(decideCorrection({ ...base, reason: 'x'.repeat(500) })).toMatchObject({ ok: true });
    expect(decideCorrection({ ...base, reason: 'x'.repeat(501) })).toMatchObject({ ok: false, code: 'REASON_REQUIRED' });
  });
  it('normalises a balance with leading zeros before comparing', () => {
    expect(decideCorrection({ ...base, field: 'balance', originalValue: '7', rawValue: '007' })).toMatchObject({ ok: false, code: 'NO_CHANGE' });
  });
});

describe('manualItemSchema', () => {
  const valid = { creditReportId: 'r-1', creditorName: 'Portfolio Recovery', itemType: 'collection', onTransunion: false, onExperian: true, onEquifax: false, reason: 'Missing from parsed report, visible on page 7' };
  it('accepts a valid manual item', () => {
    expect(manualItemSchema.safeParse(valid).success).toBe(true);
  });
  it('needs at least one bureau and a reason', () => {
    expect(manualItemSchema.safeParse({ ...valid, onExperian: false }).success).toBe(false);
    expect(manualItemSchema.safeParse({ ...valid, reason: '' }).success).toBe(false);
  });
  it('bounds the amount to the integer column', () => {
    expect(manualItemSchema.safeParse({ ...valid, amount: 2147483648 }).success).toBe(false);
  });
});

describe('dispositionSchema', () => {
  it('needs a reason for not disputing', () => {
    expect(dispositionSchema.safeParse({ disposition: 'not_disputing' }).success).toBe(false);
    expect(dispositionSchema.safeParse({ disposition: 'not_disputing', reason: 'Client is paying this account' }).success).toBe(true);
    expect(dispositionSchema.safeParse({ disposition: 'disputable' }).success).toBe(true);
  });
});
