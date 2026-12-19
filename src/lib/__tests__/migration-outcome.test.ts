import { describe, expect, it } from 'vitest';
import { serverRolledBack } from '@/lib/migration-outcome';

describe('serverRolledBack', () => {
  it('treats a Postgres error as a rollback', () => {
    expect(serverRolledBack({ code: '42704', severity: 'ERROR' })).toBe(true);
    expect(serverRolledBack({ code: '23503', severity: 'ERROR' })).toBe(true);
  });

  it('treats Node socket errors as unknown even when the code looks like a SQLSTATE', () => {
    expect(serverRolledBack({ code: 'EPIPE' })).toBe(false);
    expect(serverRolledBack({ code: 'ECONNRESET' })).toBe(false);
  });

  it('treats connection and shutdown SQLSTATE classes as unknown', () => {
    expect(serverRolledBack({ code: '08006', severity: 'FATAL' })).toBe(false);
    expect(serverRolledBack({ code: '57P01', severity: 'FATAL' })).toBe(false);
  });

  it('treats a missing error or code as unknown', () => {
    expect(serverRolledBack(undefined)).toBe(false);
    expect(serverRolledBack({ severity: 'ERROR' })).toBe(false);
  });
});
