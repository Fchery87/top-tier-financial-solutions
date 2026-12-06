import { beforeEach, describe, expect, it, vi } from 'vitest';

const uploadToR2Mock = vi.hoisted(() => vi.fn());
const valuesMock = vi.hoisted(() => vi.fn());
const insertMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/r2-storage', () => ({ uploadToR2: uploadToR2Mock }));
vi.mock('@/db/client', () => ({ db: { insert: insertMock } }));

import { importCreditReport } from '@/lib/credit-report-connectors/import';
import { ConnectorInputError, type CreditReportFile } from '@/lib/credit-report-connectors/types';

const file: CreditReportFile = {
  buffer: Buffer.from('x'),
  fileName: 'r.html',
  fileType: 'html',
  bureau: 'experian',
  reportDate: null,
  sourceProvider: 'identityiq',
};
const now = new Date('2026-12-01T00:00:00Z');

describe('importCreditReport', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    valuesMock.mockResolvedValue(undefined);
    insertMock.mockReturnValue({ values: valuesMock });
    uploadToR2Mock.mockResolvedValue({ key: 'credit-reports/c1/1-r.html', size: 1 });
  });

  it('stores the file and inserts a pending row', async () => {
    const result = await importCreditReport({ clientId: 'c1', engagementId: null, connectorId: 'file_upload', file, now });

    expect(uploadToR2Mock).toHaveBeenCalledWith(file.buffer, 'r.html', 'text/html', 'credit-reports/c1');
    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({
      clientId: 'c1',
      connectorId: 'file_upload',
      sourceProvider: 'identityiq',
      parseStatus: 'pending',
      fileUrl: 'credit-reports/c1/1-r.html',
      bureau: 'experian',
    }));
    expect(result).toMatchObject({ fileName: 'r.html', fileType: 'html', fileSize: 1, bureau: 'experian', parseStatus: 'pending', uploadedAt: now });
  });

  it('refuses an unknown connector before storing anything', async () => {
    await expect(importCreditReport({ clientId: 'c1', engagementId: null, connectorId: 'nope', file, now })).rejects.toThrow(new ConnectorInputError('Unknown report source'));
    expect(uploadToR2Mock).not.toHaveBeenCalled();
  });
});
