// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const send = vi.hoisted(() => vi.fn());
const getSignedUrl = vi.hoisted(() => vi.fn());

vi.mock('@aws-sdk/client-s3', () => ({
  S3Client: class { send = send; },
  PutObjectCommand: class { constructor(public input: Record<string, unknown>) {} },
  GetObjectCommand: class { constructor(public input: Record<string, unknown>) {} },
  DeleteObjectCommand: class { constructor(public input: Record<string, unknown>) {} },
}));
vi.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl }));

import { getSignedUploadUrl, uploadToR2 } from '@/lib/r2-storage';

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';

describe('R2 object keys', () => {
  beforeEach(() => {
    send.mockReset();
    getSignedUrl.mockReset();
    getSignedUrl.mockResolvedValue('https://signed');
  });

  it('stores an upload under a random UUID key, never the client-supplied file name', async () => {
    const result = await uploadToR2(Buffer.from('x'), '../../evil<script>.PDF', 'application/pdf', 'message-attachments');
    expect(result.key).toMatch(new RegExp(`^message-attachments/${UUID}\\.pdf$`));
    expect(result.key).not.toContain('evil');
    expect(send.mock.calls[0][0].input.Key).toBe(result.key);
  });

  it('drops an unusable extension', async () => {
    const result = await uploadToR2(Buffer.from('x'), 'noextension', 'application/pdf', 'f');
    expect(result.key).toMatch(new RegExp(`^f/${UUID}$`));
    const odd = await uploadToR2(Buffer.from('x'), 'a.p/d%f', 'application/pdf', 'f');
    expect(odd.key).toMatch(new RegExp(`^f/${UUID}$`));
  });

  it('gives two uploads of the same name different keys', async () => {
    const a = await uploadToR2(Buffer.from('x'), 'same.pdf', 'application/pdf', 'f');
    const b = await uploadToR2(Buffer.from('x'), 'same.pdf', 'application/pdf', 'f');
    expect(a.key).not.toBe(b.key);
  });

  it('uses a UUID key for presigned uploads too', async () => {
    const { key } = await getSignedUploadUrl('report name.html', 'text/plain', 'credit-reports');
    expect(key).toMatch(new RegExp(`^credit-reports/${UUID}\\.html$`));
  });
});
