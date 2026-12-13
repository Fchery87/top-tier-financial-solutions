import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { randomUUID } from 'crypto';

const R2_ACCOUNT_ID = process.env.R2_ACCOUNT_ID!;
const R2_ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID!;
const R2_SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY!;
const R2_BUCKET_NAME = process.env.R2_BUCKET_NAME || 'credit-reports';

const s3Client = new S3Client({
  region: 'auto',
  endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: R2_ACCESS_KEY_ID,
    secretAccessKey: R2_SECRET_ACCESS_KEY,
  },
});

export interface UploadResult {
  key: string;
  url: string;
  size: number;
}

/**
 * A fresh object key under `folder`: a random UUID plus the file's extension when it is a short alphanumeric one.
 * The client-supplied file name never becomes part of the key (no traversal, collisions or markup in keys);
 * callers keep the original name in their own row for display and download dispositions.
 */
function objectKey(folder: string, fileName: string): string {
  const extension = /\.([A-Za-z0-9]{1,8})$/.exec(fileName)?.[1]?.toLowerCase();
  return `${folder}/${randomUUID()}${extension ? `.${extension}` : ''}`;
}

export async function uploadToR2(
  file: Buffer,
  fileName: string,
  contentType: string,
  folder: string = 'credit-reports'
): Promise<UploadResult> {
  const key = objectKey(folder, fileName);
  
  const command = new PutObjectCommand({
    Bucket: R2_BUCKET_NAME,
    Key: key,
    Body: file,
    ContentType: contentType,
  });

  await s3Client.send(command);

  return {
    key,
    url: `https://${R2_BUCKET_NAME}.${R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${key}`,
    size: file.length,
  };
}

/** A header-safe attachment disposition: ASCII fallback plus an RFC 5987 encoded name. */
export function attachmentDisposition(fileName: string): string {
  const ascii = fileName.replace(/[^\w.\- ]+/g, '_').replace(/^\.+/, '').slice(0, 120) || 'document';
  const encoded = encodeURIComponent(fileName.slice(0, 200)).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

export async function getSignedDownloadUrl(
  key: string,
  expiresIn: number = 3600,
  /**
   * `downloadFileName` serves the file as an attachment under that name. `contentType` overrides the stored
   * Content-Type for this response, so the browser never sees a type the object was uploaded with.
   */
  options: { downloadFileName?: string; contentType?: string } = {},
): Promise<string> {
  const command = new GetObjectCommand({
    Bucket: R2_BUCKET_NAME,
    Key: key,
    ...(options.downloadFileName ? { ResponseContentDisposition: attachmentDisposition(options.downloadFileName) } : {}),
    ...(options.contentType ? { ResponseContentType: options.contentType } : {}),
  });

  return getSignedUrl(s3Client, command, { expiresIn });
}

export async function getSignedUploadUrl(
  fileName: string,
  contentType: string,
  folder: string = 'credit-reports',
  expiresIn: number = 3600
): Promise<{ key: string; uploadUrl: string }> {
  const key = objectKey(folder, fileName);
  
  const command = new PutObjectCommand({
    Bucket: R2_BUCKET_NAME,
    Key: key,
    ContentType: contentType,
  });

  const uploadUrl = await getSignedUrl(s3Client, command, { expiresIn });

  return { key, uploadUrl };
}

export async function deleteFromR2(key: string): Promise<void> {
  const command = new DeleteObjectCommand({
    Bucket: R2_BUCKET_NAME,
    Key: key,
  });

  await s3Client.send(command);
}

export async function getFileFromR2(key: string): Promise<Buffer> {
  const command = new GetObjectCommand({
    Bucket: R2_BUCKET_NAME,
    Key: key,
  });

  const response = await s3Client.send(command);
  
  if (!response.Body) {
    throw new Error('Empty response body from R2');
  }
  
  const byteArray = await response.Body.transformToByteArray();
  return Buffer.from(byteArray);
}
