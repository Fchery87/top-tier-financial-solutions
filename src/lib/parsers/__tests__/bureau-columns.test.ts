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

describe('readStatus: review round 3', () => {
  it('reads the IdentityIQ removal wording', () => {
    expect(fieldForLabel('Estimated Date of Removal:')).toBe('removalDate');
    expect(fieldForLabel('Removal Date')).toBe('removalDate');
    expect(fieldForLabel('Estimated Removal')).toBe('removalDate');
  });

  it('ignores negated late phrases and keeps the positive forms', () => {
    for (const phrase of ['Never 30 days late', 'No 60 days late', 'Not 90 days late', 'Non 30-59 days late', 'Never late 90']) {
      expect(readStatus({ paymentStatus: phrase })).toMatchObject({ lateDays: 0, derogatory: false });
    }
    expect(readStatus({ paymentStatus: '30 days late' }).lateDays).toBe(30);
    expect(readStatus({ paymentStatus: 'Late 90' }).lateDays).toBe(90);
    expect(readStatus({ paymentStatus: '30-59 Days Late' }).lateDays).toBe(30);
  });

  it('negates the whole collection phrase', () => {
    for (const phrase of ['Not in collection', 'Not placed for collection', 'No collections', 'Never in collection']) {
      expect(readStatus({ accountStatus: phrase }).accountStatus).toBe('open');
    }
    expect(readStatus({ accountStatus: 'Collection account' }).accountStatus).toBe('collection');
    expect(readStatus({ accountStatus: 'In collection' }).accountStatus).toBe('collection');
    expect(readStatus({ accountStatus: 'Placed for collection' }).accountStatus).toBe('collection');
  });

  it('lets charge-off wording win over collection, as the IdentityIQ parser does', () => {
    const both = readStatus({ accountStatus: 'Closed - Charge Off', paymentStatus: 'Collection/Chargeoff' });
    expect(both).toMatchObject({ accountStatus: 'charge_off', paymentStatus: 'charge_off', derogatory: true });
    expect(readStatus({ accountStatus: 'Collection', paymentStatus: 'Charged off' }).accountStatus).toBe('charge_off');
    // Collection from the account type applies only when the status has no charge-off.
    expect(readStatus({ accountStatus: 'Open', accountType: 'Collection' }).accountStatus).toBe('collection');
    expect(readStatus({ accountStatus: 'Charged off', accountType: 'Collection' }).accountStatus).toBe('charge_off');
    expect(readStatus({ accountStatus: 'Closed', accountType: 'Collection' }).accountStatus).toBe('collection');
  });
});

describe('readStatus: negated phrases as a whole', () => {
  it.each(['Never 30 days delinquent', 'Never late', 'No delinquency', 'Not 60 days delinquent', 'Never 30-59 days late', 'No derogatory', 'Never delinquent'])(
    '%s is not derogatory', (phrase) => {
      expect(readStatus({ paymentStatus: phrase })).toMatchObject({ derogatory: false, lateDays: 0 });
    });

  it.each(['30 days delinquent', 'Derogatory', 'Delinquent', '60 Days Late', 'Late 90'])('%s is derogatory', (phrase) => {
    expect(readStatus({ paymentStatus: phrase }).derogatory).toBe(true);
  });

  it('keeps an independent positive status field when the other field is negated', () => {
    expect(readStatus({ accountStatus: 'Never delinquent', paymentStatus: 'Derogatory' }).derogatory).toBe(true);
    expect(readStatus({ accountStatus: 'Never late', paymentStatus: '60 days late' })).toMatchObject({ derogatory: true, lateDays: 60 });
    expect(readStatus({ accountStatus: 'Derogatory', paymentStatus: 'Never late' }).derogatory).toBe(true);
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

describe('second review follow-ups', () => {
  it('keeps a debt buyer account typed as a collection when its status says charged off', async () => {
    const { accountTypeFor, readStatus } = await import('@/lib/parsers/bureau-columns');
    const status = readStatus({ accountStatus: 'Closed - Charge Off', paymentStatus: 'Collection/Chargeoff', accountType: 'Collection' });
    expect(status.accountStatus).toBe('charge_off');
    expect(accountTypeFor('Collection', undefined, status)).toBe('collection');
  });
});
