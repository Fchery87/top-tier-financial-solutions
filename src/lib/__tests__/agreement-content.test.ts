import { describe, expect, it } from 'vitest';
import { escapeHtml, feeTermsHtml, fillAgreementTemplate } from '@/lib/agreement-content';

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

  it('does not expand placeholders that appear inside a substituted value', () => {
    expect(fillAgreementTemplate('{{client_name}}|{{service_package}}', { client_name: '{{service_package}}' }, { service_package: 'X' }))
      .toBe('{{service_package}}|X');
  });

  it('escapes every HTML-significant character', () => {
    expect(escapeHtml('<a href="x">\'&\'</a>')).toBe('&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
  });
});
