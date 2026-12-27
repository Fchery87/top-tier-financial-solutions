// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));

import { encodeCursor } from '@/lib/communications-feed';
import { loadCommunicationsFeed } from '@/lib/communications-feed-loader';
import { encrypt } from '@/lib/encryption';
import { DECRYPTION_FAILED, UNREADABLE_MESSAGE_TEXT, UNREADABLE_NOTE_TEXT } from '@/lib/db-encryption';

const t = (iso: string) => new Date(iso);
const selected: Array<{ fields: string[]; chain: ReturnType<typeof queryChain<unknown[]>> }> = [];

function rowsFor(fields: string[]): unknown[] {
  if (fields.includes('senderType')) return [{ id: 'm1', senderType: 'client', content: '<b>Please call me at ada@example.com</b>', createdAt: t('2026-12-05T10:00:00Z'), subject: 'Question' }];
  if (fields.includes('status') && fields.includes('subject')) return [{ id: 'e1', subject: 'Welcome ada@example.com', status: 'sent', createdAt: t('2026-12-04T10:00:00Z') }];
  if (fields.includes('kind')) return [{ id: 'r1', kind: 'upload_document', documentType: 'government_id', reminders: 2, at: t('2026-12-03T10:00:00Z') }];
  if (fields.includes('reviewStatus')) return [{ id: 'd1', documentType: 'ssn_card', reviewStatus: 'rejected', uploadedByKind: 'client', at: t('2026-12-02T10:00:00Z') }];
  if (fields.includes('content')) return [{ id: 'n1', content: 'First line\nsecret second line', createdAt: t('2026-12-01T10:00:00Z') }];
  return [{ id: 'a1', at: t('2026-11-30T10:00:00Z') }];
}

beforeEach(() => {
  selected.length = 0;
  dbMock.select.mockImplementation((fields: Record<string, unknown>) => {
    const names = Object.keys(fields);
    const chain = queryChain(rowsFor(names));
    selected.push({ fields: names, chain });
    return chain;
  });
});

describe('loadCommunicationsFeed', () => {
  it('merges sources newest first, applies the limit and returns a cursor', async () => {
    const page = await loadCommunicationsFeed('c1', { limit: 3, before: null, includeMessageText: true });
    expect(page.entries).toHaveLength(3);
    const times = page.entries.map((e) => Date.parse(e.at));
    expect(times).toEqual([...times].sort((a, b) => b - a));
    expect(page.nextBefore).toBe(encodeCursor(page.entries[2]));
  });

  it('queries each source with a bounded, ordered, client-scoped query', async () => {
    await loadCommunicationsFeed('c1', { limit: 10, before: { at: new Date('2026-12-06T00:00:00Z'), id: 'email:zzz' }, includeMessageText: true });
    expect(selected.length).toBe(12);
    for (const { chain } of selected) {
      expect(chain.where).toHaveBeenCalledTimes(1);
      expect(chain.orderBy).toHaveBeenCalledTimes(1);
      expect(chain.limit).toHaveBeenCalledWith(11);
    }
  });

  it('never selects addresses, file names or storage locations', async () => {
    await loadCommunicationsFeed('c1', { limit: 10, before: null, includeMessageText: true });
    const forbidden = /email$|fileurl|filename|storage|fileKey|signature|ip/i;
    const toEmailLike = selected.flatMap((s) => s.fields).filter((f) => forbidden.test(f) && f !== 'subject');
    expect(toEmailLike).toEqual([]);
  });

  it('uses plain-text previews with addresses removed', async () => {
    const { entries } = await loadCommunicationsFeed('c1', { limit: 30, before: null, includeMessageText: true });
    const message = entries.find((e) => e.kind === 'message_in')!;
    expect(message.detail).toBe('Please call me at [email removed]');
    expect(entries.find((e) => e.kind === 'email')!.title).toBe('Welcome [email removed]');
    expect(entries.find((e) => e.kind === 'note')!.title).toBe('First line');
    expect(JSON.stringify(entries)).not.toContain('ada@example.com');
    expect(JSON.stringify(entries)).not.toContain('secret second line');
  });

  it('leaves message subject and text out without includeMessageText', async () => {
    const { entries } = await loadCommunicationsFeed('c1', { limit: 30, before: null });
    const message = entries.find((e) => e.kind === 'message_in')!;
    expect(message.title).toBe('Message from client');
    expect(message.detail).toBeNull();
  });

  it('links entries to tabs of the same client only', async () => {
    const { entries } = await loadCommunicationsFeed('c1', { limit: 30, before: null, includeMessageText: true });
    for (const e of entries) expect(e.href).toMatch(/^\/workspace\/clients\/c1\/(messages|documents|overview|notes)$/);
  });

  it('filters every source query by this client, including with a cursor', async () => {
    const dialect = new PgDialect();
    for (const before of [null, { at: new Date('2026-12-06T00:00:00Z'), id: 'message:m9' }]) {
      selected.length = 0;
      await loadCommunicationsFeed('client-xyz', { limit: 5, before, includeMessageText: true });
      expect(selected.length).toBe(12);
      for (const { chain } of selected) {
        const where = dialect.sqlToQuery(chain.where.mock.calls[0][0] as SQL);
        expect(where.params).toContain('client-xyz');
        expect(where.sql).toMatch(/"(client_id)"/);
      }
    }
  });

  it('adds a strictly-older compound condition when a cursor is given', async () => {
    const dialect = new PgDialect();
    await loadCommunicationsFeed('c1', { limit: 5, before: { at: new Date('2026-12-06T00:00:00Z'), id: 'email:m' }, includeMessageText: true });
    const emailWhere = selected.find((s) => s.fields.includes('subject') && s.fields.includes('status'))!;
    const query = dialect.sqlToQuery(emailWhere.chain.where.mock.calls[0][0] as SQL);
    expect(query.sql).toContain('"email_send_log"."id" <');
    expect(query.params).toContain('m');
  });

  it('emits one reminded and one escalated entry per request, apart from opened', async () => {
    const { entries } = await loadCommunicationsFeed('c1', { limit: 30, before: null, includeMessageText: true });
    const requests = entries.filter((e) => e.kind === 'request');
    expect(requests.map((e) => e.id).sort()).toEqual([
      'request-cancelled:r1', 'request-escalated:r1', 'request-fulfilled:r1', 'request-opened:r1', 'request-reminded:r1',
    ]);
    expect(requests.find((e) => e.id.startsWith('request-reminded'))!).toMatchObject({ title: 'Government ID reminder sent', detail: 'Reminders sent: 2' });
    expect(requests.find((e) => e.id.startsWith('request-escalated'))!.title).toBe('Government ID request escalated to staff');
    expect(requests.find((e) => e.id.startsWith('request-opened'))!.title).toBe('Government ID requested');
  });

  it('decrypts encrypted messages and notes, and shows plain fallbacks for unreadable rows', async () => {
    const unreadable = `v3:missing_key:${'a'.repeat(24)}:${'b'.repeat(32)}:${'c'.repeat(32)}`;
    dbMock.select.mockImplementation((fields: Record<string, unknown>) => {
      const names = Object.keys(fields);
      if (names.includes('senderType')) {
        return queryChain([
          { id: 'm-enc', senderType: 'client', content: encrypt('Encrypted portal message'), createdAt: t('2026-12-05T10:00:00Z'), subject: 'Hi' },
          { id: 'm-bad', senderType: 'admin', content: unreadable, createdAt: t('2026-12-05T09:00:00Z'), subject: 'Reply' },
        ]);
      }
      if (names.includes('content')) {
        return queryChain([
          { id: 'n-enc', content: encrypt('Encrypted staff note\nline 2'), createdAt: t('2026-12-04T10:00:00Z') },
          { id: 'n-bad', content: unreadable, createdAt: t('2026-12-04T09:00:00Z') },
        ]);
      }
      return queryChain([]);
    });

    const { entries } = await loadCommunicationsFeed('c1', { limit: 30, before: null, includeMessageText: true });
    expect(entries.find((e) => e.id === 'message:m-enc')?.detail).toBe('Encrypted portal message');
    expect(entries.find((e) => e.id === 'message:m-bad')?.detail).toBe(UNREADABLE_MESSAGE_TEXT);
    expect(entries.find((e) => e.id === 'note:n-enc')?.title).toBe('Encrypted staff note');
    expect(entries.find((e) => e.id === 'note:n-bad')?.title).toBe(UNREADABLE_NOTE_TEXT);
    expect(JSON.stringify(entries)).not.toContain(unreadable);
    expect(JSON.stringify(entries)).not.toContain(DECRYPTION_FAILED);
  });
});