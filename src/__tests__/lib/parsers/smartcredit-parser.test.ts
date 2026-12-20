import { describe, expect, it } from 'vitest';
import { parseSmartCreditReport } from '@/lib/parsers/smartcredit-parser';

describe('SmartCredit parser', () => {
  it('preserves account identity on same-creditor negative items', () => {
    const html = ['1111', '2222'].map(n => `<section data-bureau="transunion"><div class="account-item">
      <div class="creditor">Capital Bank</div><div class="acct-number">***${n}</div>
      <div class="acct-status">Charge Off</div><div class="balance-amount">$123.45</div></div></section>`).join('');
    const data = parseSmartCreditReport(html);
    expect(data.accounts).toHaveLength(2);
    expect(data.negativeItems).toMatchObject(['1111', '2222'].map(n => ({ accountNumber: `***${n}`, bureau: 'transunion' })));
  });
  it('emits bureauEvidence for bureau-scoped account sections', () => {
    const html = `
      <html>
        <body>
          <section data-bureau="transunion" class="bureau-section">
            <div class="account-item">
              <div class="creditor">Capital Bank</div>
              <div class="acct-number">***1111</div>
              <div class="acct-type">Revolving</div>
              <div class="acct-status">Open</div>
              <div class="balance-amount">$123.45</div>
              <div class="credit-limit">$500.00</div>
              <div class="date-opened">01/15/2020</div>
              <div class="date-reported">03/01/2024</div>
            </div>
          </section>
        </body>
      </html>
    `;

    const result = parseSmartCreditReport(html);
    expect(result.accounts).toHaveLength(1);
    expect(result.accounts[0]).toMatchObject({
      bureau: 'transunion',
      bureauEvidence: {
        transunion: {
          accountNumber: '***1111',
          accountType: 'Revolving',
          accountStatus: 'open',
          balance: 12345,
          creditLimit: 50000,
          paymentStatus: 'current',
          sourceText: expect.stringContaining('Capital Bank'),
        },
      },
    });
    expect(result.accounts[0].bureauEvidence?.transunion?.dateOpened?.toISOString()).toBe('2020-01-15T00:00:00.000Z');
    expect(result.accounts[0].bureauEvidence?.transunion?.dateReported?.toISOString()).toBe('2024-03-01T00:00:00.000Z');
  });

  it('keeps the removal date, DOFD, original creditor and account number on negative items', () => {
    const html = `<section data-bureau="experian"><div class="account-item">
      <div class="creditor">MIDLAND CREDIT</div><div class="acct-number">5555****</div>
      <div class="acct-type">Collection</div><div class="acct-status">Collection</div>
      <div class="balance-amount">$540.00</div><div class="original-creditor">COMENITY BANK</div>
      <div class="dofd">02/15/2021</div><div class="removal-date">08/2028</div></div></section>`;

    const [item] = parseSmartCreditReport(html).negativeItems;
    expect(item).toMatchObject({
      itemType: 'collection', creditorName: 'MIDLAND CREDIT', accountNumber: '5555****',
      originalCreditor: 'COMENITY BANK', bureau: 'experian', amount: 54000, tradelineGroup: 'smartcredit-1',
    });
    expect(item.dateOfFirstDelinquency?.toISOString()).toBe('2021-02-15T00:00:00.000Z');
    expect(item.bureauStatedRemovalDate?.toISOString()).toBe('2028-08-01T00:00:00.000Z');
  });
});
