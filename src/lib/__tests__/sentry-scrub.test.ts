import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { SENTRY_PRIVACY_OPTIONS, scrubSentryBreadcrumb, scrubSentryEvent, scrubStreamedSpan, scrubString } from '@/lib/sentry-scrub';

describe('scrubSentryEvent', () => {
  it('removes cookies, auth headers, request bodies and query strings', () => {
    const event = scrubSentryEvent({
      request: {
        url: 'https://app.example.com/api/workspace/clients?ssn=123-45-6789',
        cookies: { session: 'abc' },
        data: { ssn: '123-45-6789' },
        query_string: 'ssn=123-45-6789',
        headers: { Authorization: 'Bearer abc.def', Cookie: 's=1', 'User-Agent': 'jest' },
      },
      user: { id: 'u1', email: 'staff@example.com', ip_address: '1.2.3.4' },
    });

    expect(event.request).toEqual({
      url: 'https://app.example.com/api/workspace/clients',
      headers: { 'User-Agent': 'jest' },
    });
    expect(event.user).toEqual({ id: 'u1' });
  });

  it('redacts SSNs, emails, bank numbers and Drizzle bound parameters in messages', () => {
    const event = scrubSentryEvent({
      message: 'Lookup failed for jane@example.com ssn 123-45-6789 acct 123456789012',
      exception: {
        values: [{ value: 'Failed query: insert into "clients" ("ssn_last_4") values ($1) params: 123-45-6789,Jane,Doe' }],
      },
      extra: { bankAccountNumber: '1234567890', note: 'ok' },
    });
    const serialized = JSON.stringify(event);

    expect(serialized).not.toContain('jane@example.com');
    expect(serialized).not.toContain('123-45-6789');
    expect(serialized).not.toContain('123456789012');
    expect(serialized).not.toContain('1234567890');
    expect(serialized).not.toContain('Jane,Doe');
    expect(event.exception?.values?.[0]?.value).toContain('Failed query: insert into');
    expect(event.extra?.note).toBe('ok');
  });

  it('scrubs breadcrumbs attached to the event', () => {
    const event = scrubSentryEvent({
      breadcrumbs: [{ category: 'query', message: 'select for jane@example.com', data: { params: ['123-45-6789'], status: 200 } }],
    });
    expect(JSON.stringify(event)).not.toContain('jane@example.com');
    expect(JSON.stringify(event)).not.toContain('123-45-6789');
  });
});

describe('scrubString performance and email redaction', () => {
  const timed = (fn: () => unknown) => {
    const start = performance.now();
    fn();
    return performance.now() - start;
  };

  it('handles very long runs without an @ in under 100 ms', () => {
    expect(timed(() => scrubString('a'.repeat(100_000)))).toBeLessThan(100);
    expect(timed(() => scrubString(`/api/${'a'.repeat(16 * 1024)}`))).toBeLessThan(100);
    expect(timed(() => scrubString(`/api/${'a.'.repeat(8 * 1024)}`))).toBeLessThan(100);
  });

  it('truncates oversized input', () => {
    const result = scrubString('x'.repeat(20_000));
    expect(result.endsWith('…[truncated]')).toBe(true);
    expect(result.length).toBeLessThan(8300);
  });

  it.each([
    ['email', 8185, 'zqjane.doe@example.com', ['zqjane', '@ex', 'example']],
    ['SSN', 8188, '123-45-6789', ['123', '45-6']],
    ['9-digit bank number', 8185, '987654321', ['9876']],
    ['14-digit bank number', 8185, '98765432101234', ['9876']],
  ])('leaves no fragment of a %s straddling the truncation point', (_name, start, pii, fragments) => {
    const input = `${' '.repeat(start as number)}${pii} tail ${'z'.repeat(2000)}`;
    expect(input.indexOf(pii as string)).toBeLessThan(8192);
    expect(input.indexOf(pii as string) + (pii as string).length).toBeGreaterThan(8192);
    const result = scrubString(input);
    for (const fragment of fragments as string[]) expect(result).not.toContain(fragment);
    expect(result.endsWith('…[truncated]')).toBe(true);
  });

  it('still redacts real emails, including 64-char local parts and long domains', () => {
    expect(scrubString('mail jane.doe+tag@example.com now')).toBe('mail [REDACTED] now');
    expect(scrubString(`${'a'.repeat(64)}@example.com`)).toBe('[REDACTED]');
    const longDomain = `${'sub.'.repeat(20)}example.co.uk`;
    expect(scrubString(`x@${longDomain}`)).toBe('[REDACTED]');
  });
});

describe('scrubSentryEvent spans', () => {
  const baseSpan = { span_id: 's1', trace_id: 't1', start_timestamp: 0, status: 'ok' };

  it('redacts PII in span descriptions and string span data', () => {
    const event = scrubSentryEvent({
      type: 'transaction',
      transaction: 'GET /api/workspace/clients/jane@example.com',
      spans: [
        {
          ...baseSpan,
          description: 'select * from clients where email = jane@example.com and ssn = 123-45-6789',
          data: {
            'db.system': 'postgresql',
            'db.query.text': 'insert into "clients" values ($1) params: 123-45-6789,Jane,Doe',
            'http.url': 'https://bank.example.com/accounts/123456789012',
            'http.request.header.authorization': 'Bearer abc.def.ghi',
            'db.query.parameter.0': 'Jane',
          },
        },
      ],
    });
    const serialized = JSON.stringify(event);

    for (const secret of ['jane@example.com', '123-45-6789', 'Jane,Doe', '123456789012', 'abc.def.ghi', '"Jane"']) {
      expect(serialized).not.toContain(secret);
    }
    expect(event.spans?.[0]?.data['db.system']).toBe('postgresql');
    expect(event.spans?.[0]?.description).toContain('select * from clients');
  });

  it('redacts nested objects and arrays inside span data', () => {
    const event = scrubSentryEvent({
      spans: [
        {
          ...baseSpan,
          data: { 'custom.payload': { note: 'call jane@example.com', list: ['ssn 123-45-6789'] } } as never,
        },
      ],
    });
    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain('jane@example.com');
    expect(serialized).not.toContain('123-45-6789');
  });

  it('redacts gen_ai prompt and completion attributes but keeps model metadata', () => {
    const event = scrubSentryEvent({
      spans: [
        {
          ...baseSpan,
          op: 'gen_ai.chat',
          description: 'chat gemini-2.5-pro',
          data: {
            'gen_ai.system': 'gcp.gemini',
            'gen_ai.request.model': 'gemini-2.5-pro',
            'gen_ai.usage.input_tokens': 120,
            'gen_ai.request.messages': '[{"role":"user","content":"Dispute for Jane Doe at 12 Elm St"}]',
            'gen_ai.input.messages': '[{"role":"user"}]',
            'gen_ai.output.messages': 'Dear Equifax, Jane Doe',
            'gen_ai.response.text': 'Dear Equifax, Jane Doe disputes account',
            'gen_ai.system_instructions': 'You are drafting for Jane Doe',
            'gen_ai.tool.call.arguments': '{"name":"Jane Doe"}',
          },
        },
      ],
    });
    const data = event.spans?.[0]?.data ?? {};

    expect(JSON.stringify(event)).not.toContain('Jane Doe');
    expect(data['gen_ai.system']).toBe('gcp.gemini');
    expect(data['gen_ai.request.model']).toBe('gemini-2.5-pro');
    expect(data['gen_ai.usage.input_tokens']).toBe(120);
    expect(data['gen_ai.request.messages']).toBe('[REDACTED]');
    expect(data['gen_ai.response.text']).toBe('[REDACTED]');
  });

  it('redacts gen_ai attributes in event contexts as well', () => {
    const event = scrubSentryEvent({
      contexts: { trace: { trace_id: 't', span_id: 's', data: { 'gen_ai.request.messages': 'Jane Doe' } } },
    });
    expect(JSON.stringify(event)).not.toContain('Jane Doe');
  });
});

describe('scrubStreamedSpan (default traceLifecycle: stream)', () => {
  it('redacts PII in the span name, attributes, typed attributes and link attributes', () => {
    const span = scrubStreamedSpan({
      trace_id: 't',
      span_id: 's',
      name: 'select where email = jane@example.com',
      start_timestamp: 0,
      status: 'ok',
      is_segment: false,
      attributes: {
        'db.system': 'postgresql',
        'db.query.text': 'insert values ($1) params: 123-45-6789,Jane,Doe',
        'gen_ai.request.model': 'claude-sonnet',
        'gen_ai.input.messages': { value: '[{"content":"Jane Doe, 12 Elm St"}]', type: 'string' },
        'gen_ai.response.text': 'Dear Equifax, Jane Doe',
        'custom.nested': { value: 'acct 123456789012', type: 'string' },
      },
      links: [{ trace_id: 't', span_id: 's', attributes: { note: 'jane@example.com' } }],
    } as unknown as Parameters<typeof scrubStreamedSpan>[0]);
    const serialized = JSON.stringify(span);

    for (const secret of ['jane@example.com', '123-45-6789', 'Jane,Doe', 'Jane Doe', '123456789012']) {
      expect(serialized).not.toContain(secret);
    }
    expect(span.attributes['db.system']).toBe('postgresql');
    expect(span.attributes['gen_ai.request.model']).toBe('claude-sonnet');
    expect(span.name).toContain('select where email');
  });

  it('is installed as beforeSendSpan', () => {
    expect(SENTRY_PRIVACY_OPTIONS.beforeSendSpan).toBe(scrubStreamedSpan);
  });
});

describe('SENTRY_PRIVACY_OPTIONS', () => {
  it('turns off every PII-bearing data collection category', () => {
    expect(SENTRY_PRIVACY_OPTIONS.dataCollection).toEqual({
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      graphQL: { document: false, variables: false },
      genAI: { inputs: false, outputs: false },
      mcp: { inputs: false, outputs: false },
      databaseQueryData: false,
      queues: false,
      stackFrameVariables: false,
    });
  });

  it('wires the scrubbers into every outbound hook', () => {
    expect(SENTRY_PRIVACY_OPTIONS.beforeSend({ message: 'jane@example.com' })).toEqual({ message: '[REDACTED]' });
    expect(SENTRY_PRIVACY_OPTIONS.beforeBreadcrumb({ message: 'jane@example.com' })).toEqual({ message: '[REDACTED]' });
  });

  it('does not set the deprecated beforeSendTransaction hook (ignored under stream lifecycle)', () => {
    expect(SENTRY_PRIVACY_OPTIONS).not.toHaveProperty('beforeSendTransaction');
    expect(SENTRY_PRIVACY_OPTIONS.traceLifecycle).toBe('stream');
  });
});

describe('scrubSentryBreadcrumb', () => {
  it('drops request bodies and query parameter payloads', () => {
    const crumb = scrubSentryBreadcrumb({
      message: 'POST /api',
      data: { body: '{"ssn":"123-45-6789"}', parameters: ['x'], url: '/api', apiKey: 'sk-1' },
    });
    expect(crumb.data).toEqual({ url: '/api', apiKey: '[REDACTED]' });
  });
});

describe.each(['sentry.server.config.ts', 'instrumentation-client.ts'])('%s', (file) => {
  const source = readFileSync(join(process.cwd(), file), 'utf8');

  it('applies the shared privacy options and does not override them afterwards', () => {
    // sendDefaultPii no longer exists in @sentry/nextjs 11; dataCollection replaces it.
    expect(source).toContain("from './src/lib/sentry-scrub'");
    expect(source).toMatch(/\.\.\.SENTRY_PRIVACY_OPTIONS/);
    const afterSpread = source.slice(source.indexOf('...SENTRY_PRIVACY_OPTIONS'));
    for (const key of ['dataCollection', 'beforeSend', 'beforeSendTransaction', 'beforeSendSpan', 'beforeBreadcrumb', 'sendDefaultPii', 'traceLifecycle']) {
      expect(afterSpread).not.toMatch(new RegExp(`\\b${key}\\s*:`));
    }
  });
});

describe('sentry-scrub module', () => {
  it('has no runtime imports so it is safe to bundle into the browser', () => {
    const source = readFileSync(join(process.cwd(), 'src/lib/sentry-scrub.ts'), 'utf8');
    const imports = source.match(/^import .*$/gm) ?? [];
    for (const line of imports) expect(line).toMatch(/^import type /);
  });

  it('scrubs event tags', () => {
    const event = scrubSentryEvent({ tags: { email: 'a@b.co', note: 'ssn 123-45-6789', route: '/api/x' } });
    expect(event.tags).toEqual({ email: '[REDACTED]', note: 'ssn [REDACTED]', route: '/api/x' });
  });

  it('keeps identifier keys and epoch-ms timestamps but redacts account numbers', () => {
    const event = scrubSentryEvent({
      extra: {
        settingKey: 'site.name', accountId: 'acct-1', idempotencyKey: 'idem-1',
        startedAt: '1735689600000', accountNumber: '12345678', api_key: 'k', key: 'k',
        other: '1735689600000',
      },
    });
    expect(event.extra).toEqual({
      settingKey: 'site.name', accountId: 'acct-1', idempotencyKey: 'idem-1',
      startedAt: '1735689600000', accountNumber: '[REDACTED]', api_key: '[REDACTED]', key: '[REDACTED]',
      other: '[REDACTED]',
    });
  });

  it('redacts custom credential key names but keeps known identifier keys', () => {
    const event = scrubSentryEvent({
      extra: { webhookKey: 'w', stripe_key: 's', storageKey: 'clients/x.pdf', cacheKey: 'c' },
    });
    expect(event.extra).toEqual({
      webhookKey: '[REDACTED]', stripe_key: '[REDACTED]', storageKey: 'clients/x.pdf', cacheKey: 'c',
    });
  });
});
