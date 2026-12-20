import { describe, expect, it } from 'vitest';
import { fieldForLabel, parseMoney, readStatus, scoresFromText } from '@/lib/parsers/bureau-columns';
import { extractThreeBureauPdf } from '@/lib/parsers/pdf-report-extractors';
import { parseSmartCreditReport } from '@/lib/parsers/smartcredit-parser';

const SIZE = 1024 * 1024;
const repeat = (unit: string, size = SIZE) => unit.repeat(Math.ceil(size / unit.length));

function under(limitMs: number, run: () => void) {
  const started = performance.now();
  run();
  expect(performance.now() - started).toBeLessThan(limitMs);
}

describe('parser patterns stay linear on adversarial input', () => {
  it.each(['TransUnion Score ', 'Experian ', 'Equifax FICO 8 ', 'Experian score 475 ', 'TransUnion score 1-'])(
    'scoresFromText on repeated %s', (unit) => under(3000, () => scoresFromText(repeat(unit))));

  it.each(['never 30 days ', 'no been in ', 'never ', '30-', '30 - 59 ', 'derog ', ' ', 'late ', '$(-'])(
    'readStatus on repeated %j', (unit) => under(3000, () => readStatus({ accountStatus: repeat(unit), paymentStatus: repeat(unit) })));

  it('fieldForLabel and parseMoney on long labels and amounts', () => {
    under(3000, () => {
      fieldForLabel(repeat('Account '));
      fieldForLabel(repeat(' '));
      parseMoney(repeat('$ - '));
      parseMoney(repeat('1,'));
    });
  });

  it.each(['A:', 'A\tB\t', 'TransUnion  Experian  ', 'Account #:  ', 'x '])(
    'extractThreeBureauPdf on repeated %j', (unit) => under(2000, () => {
      extractThreeBureauPdf(`TransUnion\tExperian\n${repeat(unit, SIZE / 4)}`, 'smartcredit');
    }));

  it('extractThreeBureauPdf on one huge label line', () => {
    under(2000, () => extractThreeBureauPdf(`TransUnion\tExperian\n${repeat('a ', SIZE / 4)}:`, 'smartcredit'));
  });

  it.each([
    ['address commas', `<div class="profile-section"><div class="address-block" data-bureau="transunion">${repeat('a,', 30000)}</div></div>`],
    ['SSN', `<body>${repeat('SSN ', SIZE / 4)}</body>`],
    ['Social Security', `<body>${repeat('Social  ', SIZE / 4)}</body>`],
    ['DOB', `<body>${repeat('DOB ', SIZE / 4)}</body>`],
  ])('parseSmartCreditReport with hostile %s', (_name, html) => under(2000, () => parseSmartCreditReport(html)));
});
