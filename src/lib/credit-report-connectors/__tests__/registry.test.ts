import { describe, expect, it } from 'vitest';
import { getConnector, listConnectors } from '@/lib/credit-report-connectors/registry';
import { fileUploadConnector } from '@/lib/credit-report-connectors/file-upload';

describe('connector registry', () => {
  it('returns the file upload connector by id', () => {
    expect(getConnector('file_upload')).toBe(fileUploadConnector);
  });

  it('returns null for an unregistered connector', () => {
    expect(getConnector('identityiq')).toBeNull();
  });

  it('lists connectors without functions', () => {
    expect(listConnectors()).toEqual([
      { id: 'file_upload', label: 'File upload', capabilities: { upload: true, pull: false } },
    ]);
  });
});
