import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_EMAIL_TEMPLATES, HTML_ESCAPED_VARIABLES, escapeHtml, renderTemplate } from '@/lib/email-service';
vi.mock('@/db/client', () => ({ db: {} }));


describe('renderTemplate', () => {
  it('does not expand $ replacement patterns in values', () => {
    expect(renderTemplate('Reason: {{rejection_reason}}', { rejection_reason: "cost $& and $' and $`" }))
      .toBe("Reason: cost $& and $' and $`");
  });

  it('escapes only the listed variables when asked', () => {
    const out = renderTemplate('<p>{{rejection_reason}}</p>{{other}}', { rejection_reason: '<a href="x">hi</a>', other: '<b>kept</b>' }, { escapeKeys: HTML_ESCAPED_VARIABLES });
    expect(out).toBe('<p>&lt;a href=&quot;x&quot;&gt;hi&lt;/a&gt;</p><b>kept</b>');
  });

  it('keeps $& literal and escapes markup in the rejection email body', () => {
    const template = DEFAULT_EMAIL_TEMPLATES.find((t) => t.triggerType === 'document_rejected');
    expect(template).toBeDefined();
    const html = renderTemplate(template!.htmlContent, {
      client_first_name: 'Ann',
      document_type_label: 'government ID',
      rejection_reason: '<a href="http://evil">click</a> $&',
    }, { escapeKeys: HTML_ESCAPED_VARIABLES });
    expect(html).not.toContain('<a href="http://evil"');
    expect(html).toContain('&lt;a href=&quot;http://evil&quot;&gt;click&lt;/a&gt; $&amp;');
    expect(html).toContain('Your government ID document was not accepted.');
  });

  it('escapeHtml handles the five characters', () => {
    expect(escapeHtml(`&<>"'`)).toBe('&amp;&lt;&gt;&quot;&#39;');
  });
});
