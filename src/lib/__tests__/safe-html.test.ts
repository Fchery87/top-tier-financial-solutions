import { describe, expect, it } from 'vitest';
import { escapeHtml, REPORT_CSP, sanitizeHtml } from '@/lib/safe-html';

describe('sanitizeHtml', () => {
  it('removes executable HTML while preserving simple formatting', () => {
    const sanitized = sanitizeHtml('<p onclick="alert(1)">Hello <strong>client</strong></p><script>alert(1)</script><img src=x onerror="alert(1)">');

    expect(sanitized).toContain('<p>Hello <strong>client</strong></p>');
    expect(sanitized).not.toContain('<script');
    expect(sanitized).not.toContain('onclick');
    expect(sanitized).not.toContain('onerror');
    expect(sanitized).not.toContain('<img');
  });

  it.each([
    '<svg/onload=alert(1)>',
    '<img src=x onerror=alert(1)>',
    '<a href="javascript:alert(1)">x</a>',
    '<iframe src="javascript:alert(1)"></iframe>',
    '<scr<script>ipt>alert(1)</scr</script>ipt>',
    '<p onmouseover=alert(1)>x</p>',
    '<math><mtext><table><mglyph><style><img src=x onerror=alert(1)>',
    '<style>body{background:url(javascript:alert(1))}</style>',
  ])('strips unsafe markup from %s', (payload) => {
    const out = sanitizeHtml(payload).toLowerCase();
    expect(out).not.toMatch(/<(svg|img|iframe|script|style|math|a)\b/);
    expect(out).not.toMatch(/\bon\w+\s*=/);
    expect(out).not.toContain('javascript:');
  });

  it('keeps allowed formatting tags and drops their attributes', () => {
    expect(sanitizeHtml('<h2 style="x" class="y">T</h2><ul><li>a</li></ul><em>e</em>')).toBe('<h2>T</h2><ul><li>a</li></ul><em>e</em>');
  });
});

describe('escapeHtml', () => {
  it('escapes HTML metacharacters and tolerates nullish input', () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
    expect(escapeHtml(null)).toBe('');
    expect(escapeHtml(undefined)).toBe('');
    expect(escapeHtml(42)).toBe('42');
  });
});

describe('REPORT_CSP', () => {
  it('is the locked-down policy for server-rendered report HTML', () => {
    expect(REPORT_CSP).toBe("default-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; frame-ancestors 'self'; form-action 'none'; base-uri 'none'");
  });
});
