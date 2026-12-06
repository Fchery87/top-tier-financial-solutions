import type { BureauCell, BureauGridAccount } from '@/lib/report-view/bureau-grid-model';

const cell = (rowId: string, overrides: Partial<BureauCell> = {}): BureauCell => ({
  rowId, accountNumberMasked: '****9876', status: 'Open', balanceCents: 50000, dateOpened: '2020-03-01',
  dateOfFirstDelinquency: null, pastDueCents: null, paymentHistory: null, corrected: [], values: {}, ...overrides,
});

/** Midland: a TransUnion row whose creditor name was corrected, plus one collection item on two bureaus. */
export const midlandAccount: BureauGridAccount = {
  key: 'midland',
  creditorName: 'Midland Credit',
  bureaus: {
    transunion: cell('tu-1', {
      corrected: ['creditor_name'],
      values: {
        creditor_name: 'Midland Credit', original_creditor: null, account_number: '5500123456789876',
        balance: '50000', date_opened: '2020-03-01', date_of_first_delinquency: null,
      },
    }),
  },
  unknownBureau: null,
  mismatchFields: [],
  negativeItems: [{
    id: 'ni-1', itemType: 'collection', bureaus: ['transunion', 'experian'], disposition: 'disputable', source: 'parsed',
    corrected: [], suggestedReasonCode: null,
    values: {
      creditor_name: 'Midland Credit', original_creditor: 'Capital One', item_type: 'collection', balance: '50000',
      date_of_first_delinquency: '2021-01-15', on_transunion: 'true', on_experian: 'true', on_equifax: 'false',
    },
  }],
  findings: [],
  disputes: [],
  corrections: [{
    targetKind: 'credit_account', targetId: 'tu-1', field: 'creditor_name', original: 'MIDLND', corrected: 'Midland Credit',
    by: 'Sam Staff', at: '2026-11-30T12:00:00.000Z', reason: 'Parser truncated the name',
  }],
  inNextRound: [],
  deletionCharges: [],
};
