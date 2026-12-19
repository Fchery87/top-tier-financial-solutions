import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'crypto';

const uploadToR2Mock = vi.hoisted(() => vi.fn());
const deleteFromR2Mock = vi.hoisted(() => vi.fn());
const valuesMock = vi.hoisted(() => vi.fn());
const insertMock = vi.hoisted(() => vi.fn());
const duplicatesMock = vi.hoisted(() => ({ findLiveDuplicate: vi.fn() }));
const engagementMock = vi.hoisted(() => ({ resolveActiveRestorationEngagement: vi.fn() }));

vi.mock('@/lib/r2-storage', () => ({ uploadToR2: uploadToR2Mock, deleteFromR2: deleteFromR2Mock }));
vi.mock('@/db/client', () => ({ db: { insert: insertMock } }));
vi.mock('@/lib/credit-report-engagement', () => engagementMock);
vi.mock('@/lib/credit-report-duplicates', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/credit-report-duplicates')>()),
  findLiveDuplicate: duplicatesMock.findLiveDuplicate,
}));

import { importCreditReport } from '@/lib/credit-report-connectors/import';
import { ConnectorInputError, DuplicateReportError, type CreditReportFile } from '@/lib/credit-report-connectors/types';

const file: CreditReportFile = {
  buffer: Buffer.from('x'),
  fileName: 'r.html',
  fileType: 'html',
  bureau: 'experian',
  reportDate: null,
  sourceProvider: 'identityiq',
};
const now = new Date('2026-12-01T00:00:00Z');
const run = (engagementId: string | null = null) => importCreditReport({ clientId: 'c1', engagementId, connectorId: 'file_upload', file, now });

describe('importCreditReport', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    valuesMock.mockResolvedValue(undefined);
    insertMock.mockReturnValue({ values: valuesMock });
    uploadToR2Mock.mockResolvedValue({ key: 'credit-reports/c1/1-r.html', size: 1 });
    deleteFromR2Mock.mockResolvedValue(undefined);
    duplicatesMock.findLiveDuplicate.mockResolvedValue(null);
    engagementMock.resolveActiveRestorationEngagement.mockResolvedValue({ engagementId: null, activeCount: 0 });
  });

  it('stores the file and inserts a pending row with its SHA-256', async () => {
    const result = await run();

    expect(uploadToR2Mock).toHaveBeenCalledWith(file.buffer, 'r.html', 'text/html', 'credit-reports/c1');
    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({
      clientId: 'c1',
      connectorId: 'file_upload',
      sourceProvider: 'identityiq',
      parseStatus: 'pending',
      fileUrl: 'credit-reports/c1/1-r.html',
      bureau: 'experian',
      fileHash: createHash('sha256').update('x').digest('hex'),
    }));
    expect(result).toMatchObject({ fileName: 'r.html', fileType: 'html', fileSize: 1, bureau: 'experian', parseStatus: 'pending', uploadedAt: now });
  });

  it('refuses an unknown connector before storing anything', async () => {
    await expect(importCreditReport({ clientId: 'c1', engagementId: null, connectorId: 'nope', file, now })).rejects.toThrow(new ConnectorInputError('Unknown report source'));
    expect(uploadToR2Mock).not.toHaveBeenCalled();
  });

  it('stamps the client\'s single active Credit Restoration engagement', async () => {
    engagementMock.resolveActiveRestorationEngagement.mockResolvedValue({ engagementId: 'eng-1', activeCount: 1 });
    await run();
    expect(engagementMock.resolveActiveRestorationEngagement).toHaveBeenCalledWith('c1');
    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({ serviceEngagementId: 'eng-1' }));
  });

  it('leaves the engagement null when none or several are active', async () => {
    engagementMock.resolveActiveRestorationEngagement.mockResolvedValue({ engagementId: null, activeCount: 2 });
    await run();
    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({ serviceEngagementId: null }));
  });

  it('keeps an engagement the caller names without looking one up', async () => {
    await run('eng-9');
    expect(engagementMock.resolveActiveRestorationEngagement).not.toHaveBeenCalled();
    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({ serviceEngagementId: 'eng-9' }));
  });

  it('returns a 409 for a live duplicate before uploading anything', async () => {
    duplicatesMock.findLiveDuplicate.mockResolvedValue({ id: 'old' });
    const error = await run().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DuplicateReportError);
    expect((error as DuplicateReportError).status).toBe(409);
    expect(uploadToR2Mock).not.toHaveBeenCalled();
    expect(insertMock).not.toHaveBeenCalled();
    expect(duplicatesMock.findLiveDuplicate).toHaveBeenCalledWith('c1', createHash('sha256').update('x').digest('hex'));
  });

  it('allows the upload when the pre-check finds only failed or rejected copies (they are not live)', async () => {
    duplicatesMock.findLiveDuplicate.mockResolvedValue(null);
    await expect(run()).resolves.toMatchObject({ parseStatus: 'pending' });
  });

  it('maps a concurrent duplicate (23505) to a 409 and deletes the orphaned object', async () => {
    valuesMock.mockRejectedValue(Object.assign(new Error('duplicate key'), { code: '23505', constraint: 'credit_reports_client_file_hash_live_key' }));
    await expect(run()).rejects.toBeInstanceOf(DuplicateReportError);
    expect(deleteFromR2Mock).toHaveBeenCalledWith('credit-reports/c1/1-r.html');
  });

  it('sees a 23505 wrapped in a driver error cause', async () => {
    valuesMock.mockRejectedValue(Object.assign(new Error('Failed query'), { cause: { code: '23505', constraint: 'credit_reports_client_file_hash_live_key' } }));
    await expect(run()).rejects.toBeInstanceOf(DuplicateReportError);
    expect(deleteFromR2Mock).toHaveBeenCalledTimes(1);
  });

  it('rethrows other insert errors after removing the stored file', async () => {
    valuesMock.mockRejectedValue(new Error('connection lost'));
    await expect(run()).rejects.toThrow('connection lost');
    expect(deleteFromR2Mock).toHaveBeenCalledTimes(1);
  });

  it('still reports the duplicate when the orphan cleanup fails', async () => {
    valuesMock.mockRejectedValue(Object.assign(new Error('dup'), { code: '23505' }));
    deleteFromR2Mock.mockRejectedValue(new Error('r2 down'));
    await expect(run()).rejects.toBeInstanceOf(DuplicateReportError);
  });
});
