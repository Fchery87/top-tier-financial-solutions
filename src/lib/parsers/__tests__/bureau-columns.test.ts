import { describe, expect, it } from 'vitest';
import { fieldForLabel, parseMoney, readStatus, scoresFromText } from '../bureau-columns';

describe('scoresFromText', () => {
  it('reads scores that follow a score keyword', () => {
    expect(scoresFromText('TransUnion VantageScore 3.0: 701\nExperian FICO Score 688\nEquifax Score: 702'))
      .toEqual({ transunion: 701, experian: 688, equifax: 702 });
    expect(scoresFromText('Equifax 702 score')).toEqual({});
  });

  it('never reads phone numbers or addresses as scores', () => {
    expect(scoresFromText('Contact TransUnion at 800-916-8800')).toEqual({});
    expect(scoresFromText('Experian, 475 Anton Blvd, Costa Mesa')).toEqual({});
    expect(scoresFromText('Equifax Score 800-685-1111')).toEqual({});
    expect(scoresFromText('Experian score 475 Anton Blvd')).toEqual({});
  });
});

describe('fieldForLabel', () => {
  it('anchors status labels so date and update labels do not match', () => {
    expect(fieldForLabel('Account Status:')).toBe('accountStatus');
    expect(fieldForLabel('Status')).toBe('accountStatus');
    expect(fieldForLabel('Status Date')).toBeUndefined();
    expect(fieldForLabel('Status Updated')).toBeUndefined();
    expect(fieldForLabel('Balance Updated')).toBeUndefined();
    expect(fieldForLabel('Balance')).toBe('balance');
    expect(fieldForLabel('Current Balance')).toBe('balance');
    expect(fieldForLabel('Type of loan')).toBeUndefined();
    expect(fieldForLabel('Account Type')).toBe('accountType');
    expect(fieldForLabel('Payment Status')).toBe('paymentStatus');
  });
});

describe('readStatus', () => {
  it('does not treat negated phrases as derogatory', () => {
    expect(readStatus({ accountStatus: 'Open', paymentStatus: 'Never delinquent' }).derogatory).toBe(false);
    expect(readStatus({ paymentStatus: 'No derogatory marks' }).derogatory).toBe(false);
    expect(readStatus({ paymentStatus: 'Not delinquent' }).derogatory).toBe(false);
    expect(readStatus({ paymentStatus: 'Delinquent' }).derogatory).toBe(true);
  });

  it('reads the IdentityIQ derog abbreviation', () => {
    expect(readStatus({ accountStatus: 'Derog' }).derogatory).toBe(true);
    expect(readStatus({ accountStatus: 'Open', paymentStatus: 'Derog.' }).derogatory).toBe(true);
  });

  it('reads day ranges by their lower bound', () => {
    const status = readStatus({ paymentStatus: '30-59 Days Late' });
    expect(status.lateDays).toBe(30);
    expect(status.paymentStatus).toBe('30_days_late');
    expect(status.derogatory).toBe(true);
    expect(readStatus({ paymentStatus: '60 - 89 days past due' }).lateDays).toBe(60);
  });
});

describe('parseMoney', () => {
  it('keeps the sign', () => {
    expect(parseMoney('-$50.00')).toBe(-5000);
    expect(parseMoney('$-50.00')).toBe(-5000);
    expect(parseMoney('($50.00)')).toBe(-5000);
    expect(parseMoney('$1,250.50')).toBe(125050);
    expect(parseMoney('$0')).toBe(0);
  });
});

describe('review follow-ups', () => {
  it('ignores negated collection and charge-off wording', async () => {
    const { readStatus } = await import('@/lib/parsers/bureau-columns');
    expect(readStatus({ paymentStatus: 'No collections' })).toMatchObject({ accountStatus: 'open', derogatory: false });
    expect(readStatus({ accountStatus: 'Not charged off' })).toMatchObject({ accountStatus: 'open', derogatory: false });
    expect(readStatus({ accountStatus: 'Charged Off' }).accountStatus).toBe('charge_off');
  });

  it('maps "Balance Owed" and "Account Balance" to the balance field', async () => {
    const { fieldForLabel } = await import('@/lib/parsers/bureau-columns');
    expect(fieldForLabel('Balance Owed:')).toBe('balance');
    expect(fieldForLabel('Account Balance:')).toBe('balance');
    expect(fieldForLabel('Balance Updated:')).toBeUndefined();
  });
});
