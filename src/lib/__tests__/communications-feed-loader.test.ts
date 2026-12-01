// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));

import { loadCommunicationsFeed } from '@/lib/communications-feed-loader';

const t = (iso: string) => new Date(iso);
const selected: Array<{ fields: string[]; chain: ReturnType<typeof queryChain<unknown[]>> }> = [];

function rowsFor(fields: string[]): unknown[] {
  if (fields.includes('senderType')) return [{ id: 'm1', senderType: 'client', content: '<b>Please call me at ada@example.com</b>', createdAt: t('2026-12-05T10:00:00Z'), subject: 'Question' }];
  if (fields.includes('status') && fields.includes('subject')) return [{ id: 'e1', subject: 'Welcome ada@example.com', status: 'sent', createdAt: t('2026-12-04T10:00:00Z') }];
  if (fields.includes('kind')) return [{ id: 'r1', kind: 'upload_document', documentType: 'government_id', at: t('2026-12-03T10:00:00Z') }];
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
    expect(page.nextBefore).toBe(page.entries[2].at);
  });

  it('queries each source with a bounded, ordered, client-scoped query', async () => {
    await loadCommunicationsFeed('c1', { limit: 10, before: new Date('2026-12-06T00:00:00Z'), includeMessageText: true });
    expect(selected.length).toBeGreaterThanOrEqual(6);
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
    const { entries } = await loadCommunicationsFeed('c1', { limit: 10, before: null, includeMessageText: true });
    const message = entries.find((e) => e.kind === 'message_in')!;
    expect(message.detail).toBe('Please call me at [email removed]');
    expect(entries.find((e) => e.kind === 'email')!.title).toBe('Welcome [email removed]');
    expect(entries.find((e) => e.kind === 'note')!.title).toBe('First line');
    expect(JSON.stringify(entries)).not.toContain('ada@example.com');
    expect(JSON.stringify(entries)).not.toContain('secret second line');
  });

  it('leaves message subject and text out without includeMessageText', async () => {
    const { entries } = await loadCommunicationsFeed('c1', { limit: 10, before: null });
    const message = entries.find((e) => e.kind === 'message_in')!;
    expect(message.title).toBe('Message from client');
    expect(message.detail).toBeNull();
  });

  it('links entries to tabs of the same client only', async () => {
    const { entries } = await loadCommunicationsFeed('c1', { limit: 20, before: null, includeMessageText: true });
    for (const e of entries) expect(e.href).toMatch(/^\/workspace\/clients\/c1\/(messages|documents|overview|notes)$/);
  });
});
