import { describe, expect, it } from 'vitest';
import {
  AGREEMENT_SIGNING_PLACEHOLDERS,
  EMPTY_ADVERSE_ITEMS_MESSAGE,
  escapeHtml,
  extractAgreementPlaceholders,
  feeTermsHtml,
  fillAgreementTemplate,
  findUnknownAgreementPlaceholders,
  formatAdverseItemsHtml,
  formatAgreementNumber,
  multilineTextHtml,
} from '@/lib/agreement-content';
import { AGREEMENT_INITIAL_FIELDS, NY_SERVICE_AGREEMENT_TEMPLATE } from '@/lib/service-agreement-template';

describe('fillAgreementTemplate', () => {
  it('escapes substituted values and leaves unknown placeholders for signing', () => {
    expect(fillAgreementTemplate(
      '<p>{{client_name}}</p><div>{{service_package}}</div><span>{{client_signature}}</span>',
      { client_name: '<img src=x onerror=alert(1)> O\'Neil & Co' },
      { service_package: feeTermsHtml('Plan <b>A</b>') },
    )).toBe(
      '<p>&lt;img src=x onerror=alert(1)&gt; O&#39;Neil &amp; Co</p>'
      + '<div><p style="font-size: 12px; margin: 0 0 6px 0;">Plan &lt;b&gt;A&lt;/b&gt;</p></div>'
      + '<span>{{client_signature}}</span>',
    );
  });

  it('does not expand placeholders inside a substituted value and neutralises braces for signing', () => {
    expect(fillAgreementTemplate('{{client_name}}|{{service_package}}', { client_name: '{{service_package}}' }, { service_package: 'X' }))
      .toBe('&#123;&#123;service_package&#125;&#125;|X');
  });

  it('escapes every HTML-significant character', () => {
    expect(escapeHtml('<a href="x">\'&\'</a>')).toBe('&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
  });

  it('formats multi-line addresses with escaped text and <br/>', () => {
    expect(multilineTextHtml('<b>100 Main & Co</b>\r\nSuite {{x}}')).toBe(
      '&lt;b&gt;100 Main &amp; Co&lt;/b&gt;<br/>Suite &#123;&#123;x&#125;&#125;',
    );
  });

  it('derives a short readable agreement number from the id', () => {
    expect(formatAgreementNumber('a1b2c3d4-e5f6-7890-abcd-ef1234567890')).toBe('AG-A1B2C3D4');
  });

  it('exports the single signing placeholder list and validates the built-in template cleanly', () => {
    expect(AGREEMENT_SIGNING_PLACEHOLDERS).toEqual([
      'client_signature',
      'signature_date',
      'cancellation_deadline',
      ...AGREEMENT_INITIAL_FIELDS,
    ]);
    expect(findUnknownAgreementPlaceholders(NY_SERVICE_AGREEMENT_TEMPLATE)).toEqual([]);
    expect(extractAgreementPlaceholders('{{a}} {{b}} {{a}}')).toEqual(['a', 'b']);
  });

  it('formats adverse items with escaped creditor, plain type, bureaus, and masked last 4 only', () => {
    expect(formatAdverseItemsHtml([])).toContain(EMPTY_ADVERSE_ITEMS_MESSAGE);
    const html = formatAdverseItemsHtml([
      {
        creditorName: '<b>Acme {{bad}}</b>',
        itemType: 'charge_off',
        onTransunion: true,
        onExperian: true,
        onEquifax: false,
        account: { accountNumber: '****4321' },
      },
      {
        creditorName: 'Unmasked Bank',
        itemType: 'collection',
        onEquifax: true,
        account: { accountNumber: '4111222233334444' },
      },
    ]);
    expect(html).toContain('&lt;b&gt;Acme &#123;&#123;bad&#125;&#125;&lt;/b&gt;');
    expect(html).toContain('Charge-off');
    expect(html).toContain('TransUnion, Experian; ending in 4321');
    expect(html).not.toContain('4444');
  });
});
