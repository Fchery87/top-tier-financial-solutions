import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  logServerEvent,
  setServerLogSinkForTests,
  type ServerLogEvent,
} from '@/lib/server-logger';

describe('logServerEvent', () => {
  afterEach(() => {
    setServerLogSinkForTests(undefined);
  });

  it('drops banking, birth-date, password and key metadata fields', () => {
    const sink = vi.fn<(event: ServerLogEvent) => void>();
    setServerLogSinkForTests(sink);

    logServerEvent({
      level: 'info',
      event: 'sensitive.keys',
      metadata: {
        routingNumber: '021000021',
        accountNumber: '1234567890',
        dob: '1990-01-01',
        birthDate: '1990-01-01',
        bankName: 'Acme',
        password: 'pw',
        passcode: '1234',
        apiKey: 'sk-1',
        encryptionKey: 'k',
        authorization: 'private',
        params: ['private'],
        attempts: 2,
      },
    });

    expect(sink).toHaveBeenCalledWith(expect.objectContaining({ metadata: { attempts: 2 } }));
  });

  it('keeps identifier keys while still dropping sensitive compound keys', () => {
    const sink = vi.fn<(event: ServerLogEvent) => void>();
    setServerLogSinkForTests(sink);

    logServerEvent({
      level: 'info',
      event: 'key.matrix',
      metadata: {
        settingKey: 'site.name',
        accountId: 'acct-1',
        idempotencyKey: 'idem-1',
        requestId: 'req-1',
        userId: 'user-1',
        clientId: 'client-1',
        account_number: '1',
        bankAccount: '2',
        api_key: '3',
        privateKey: '4',
        key: '5',
        url: 'https://x.test',
      },
    });

    expect(sink).toHaveBeenCalledWith(expect.objectContaining({
      metadata: {
        settingKey: 'site.name',
        accountId: 'acct-1',
        idempotencyKey: 'idem-1',
        requestId: 'req-1',
        userId: 'user-1',
        clientId: 'client-1',
      },
    }));
  });

  it('scrubs inline database parameters and authorization values', () => {
    const sink = vi.fn<(event: ServerLogEvent) => void>();
    setServerLogSinkForTests(sink);
    logServerEvent({ level: 'error', event: 'query.failed', metadata: {
      message: 'query failed\nparams: private value', trace: 'Bearer private',
    } });
    expect(JSON.stringify(sink.mock.calls)).not.toContain('private');
  });

  it('emits structured operational metadata while recursively redacting sensitive fields', () => {
    const sink = vi.fn<(event: ServerLogEvent) => void>();
    setServerLogSinkForTests(sink);

    logServerEvent({
      level: 'error',
      event: 'client.read.failed',
      requestId: 'request-1',
      route: '/api/workspace/clients/client-1',
      method: 'GET',
      status: 500,
      actorUserId: 'admin-1',
      resourceType: 'client_record',
      resourceId: 'client-1',
      metadata: {
        retryable: true,
        email: 'client@example.com',
        nested: {
          promptContext: 'private prompt',
          displayName: 'Allowed operational label',
          tokens: ['one', 'two'],
        },
      },
    });

    expect(sink).toHaveBeenCalledWith({
      level: 'error',
      event: 'client.read.failed',
      requestId: 'request-1',
      route: '/api/workspace/clients/client-1',
      method: 'GET',
      status: 500,
      actorUserId: 'admin-1',
      resourceType: 'client_record',
      resourceId: 'client-1',
      metadata: {
        retryable: true,
        nested: {
          displayName: 'Allowed operational label',
        },
      },
    });
  });

  it('normalizes errors without serializing attached or message data', () => {
    const sink = vi.fn<(event: ServerLogEvent) => void>();
    setServerLogSinkForTests(sink);
    const error = Object.assign(new Error('Database unavailable'), {
      email: 'client@example.com',
      content: 'private letter content',
    });

    logServerEvent({
      level: 'error',
      event: 'database.query.failed',
      error,
    });

    expect(sink).toHaveBeenCalledWith(expect.objectContaining({
      level: 'error',
      event: 'database.query.failed',
      error: {
        name: 'Error',
      },
    }));
    expect(JSON.stringify(sink.mock.calls)).not.toContain('Database unavailable');
    expect(JSON.stringify(sink.mock.calls)).not.toContain('client@example.com');
    expect(JSON.stringify(sink.mock.calls)).not.toContain('private letter content');
  });
});
