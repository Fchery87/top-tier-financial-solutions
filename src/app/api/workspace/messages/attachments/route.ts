import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/db/client';
import { messageAttachments, messages } from '@/db/schema';
import { eq } from 'drizzle-orm';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { uploadToR2, getSignedDownloadUrl, deleteFromR2 } from '@/lib/r2-storage';
import { uploadLimiter } from '@/lib/rate-limit';
import { rateLimited } from '@/lib/rate-limit-middleware';
import { readFormData, requiredFile } from '@/lib/request-validation';
import { logServerEvent } from '@/lib/server-logger';
import { contentMatchesDeclaredType, DOCUMENT_UPLOAD_MIME_TYPES, servedContentType } from '@/lib/client-documents/file-safety';
import { recordSensitiveRead } from '@/lib/sensitive-read-audit';
import { recordAdminActivity } from '@/lib/admin-activity';

/** Attachments are client correspondence: the signed link is only good long enough to open the file. */
const SIGNED_URL_TTL_SECONDS = 60;

// POST - Upload attachment to a message
async function postHandler(request: NextRequest) {
  try {
    const adminUser = await requireCapability('messages:write');
    if (!adminUser) {
      return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 401 }));
    }

    const parsedForm = await readFormData(request);
    if (parsedForm.kind !== 'valid') {
      return NextResponse.json({ error: 'Invalid upload form' }, { status: 400 });
    }

    const fileResult = requiredFile(parsedForm.data, 'file');
    if (fileResult.kind !== 'valid') {
      return NextResponse.json({ error: 'No file provided' }, { status: 400 });
    }
    const file = fileResult.data;
    if (file.size === 0) {
      return NextResponse.json({ error: 'The file is empty' }, { status: 400 });
    }

    const rawMessageId = parsedForm.data.get('message_id');
    if (rawMessageId !== null && typeof rawMessageId !== 'string') {
      return NextResponse.json({ error: 'Message ID must be text' }, { status: 400 });
    }
    const messageId = rawMessageId ?? '';
    if (!messageId) {
      return NextResponse.json({ error: 'Message ID is required' }, { status: 400 });
    }

    // Verify message exists
    const [message] = await db
      .select({ id: messages.id })
      .from(messages)
      .where(eq(messages.id, messageId))
      .limit(1);

    if (!message) {
      return NextResponse.json({ error: 'Message not found' }, { status: 404 });
    }

    // Validate file size (max 10MB)
    const maxSize = 10 * 1024 * 1024;
    if (file.size > maxSize) {
      return NextResponse.json({ error: 'File too large. Maximum size is 10MB.' }, { status: 400 });
    }

    if (!DOCUMENT_UPLOAD_MIME_TYPES.has(file.type)) {
      return NextResponse.json({ error: 'Invalid file type. Allowed: PDF, TXT, images, Word documents.' }, { status: 400 });
    }

    // The browser-declared type is not trusted: the leading bytes must match it.
    const fileBuffer = Buffer.from(await file.arrayBuffer());
    if (!contentMatchesDeclaredType(fileBuffer, file.type)) {
      return NextResponse.json({ error: 'The file content does not match its type.' }, { status: 400 });
    }

    // Upload to R2 under a random key; the original name stays in the row for display.
    const uploadResult = await uploadToR2(
      fileBuffer,
      file.name,
      file.type,
      'message-attachments'
    );

    // Save attachment record to database
    const attachmentId = crypto.randomUUID();
    await db.insert(messageAttachments).values({
      id: attachmentId,
      messageId,
      fileName: file.name,
      fileUrl: uploadResult.key, // Store R2 key
      fileSize: uploadResult.size,
      fileType: file.type,
    });

    return NextResponse.json({
      id: attachmentId,
      file_name: file.name,
      file_size: uploadResult.size,
      file_type: file.type,
      message: 'Attachment uploaded successfully',
    }, { status: 201 });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.messages.attachments.error', error: error });
    return NextResponse.json({ error: 'Failed to upload attachment' }, { status: 500 });
  }
}

export const POST = rateLimited(uploadLimiter)(postHandler);

// GET - Get signed download URL for attachment
export async function GET(request: NextRequest) {
  try {
    const adminUser = await requireCapability('messages:read');
    if (!adminUser) {
      return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 401 }));
    }

    const { searchParams } = new URL(request.url);
    const attachmentId = searchParams.get('id');

    if (!attachmentId) {
      return NextResponse.json({ error: 'Attachment ID is required' }, { status: 400 });
    }

    // Get attachment
    const [attachment] = await db
      .select()
      .from(messageAttachments)
      .where(eq(messageAttachments.id, attachmentId))
      .limit(1);

    if (!attachment) {
      return NextResponse.json({ error: 'Attachment not found' }, { status: 404 });
    }

    // Audit before any URL exists; a failed audit write fails the read (caught below as a 500).
    await recordSensitiveRead(db, {
      kind: 'message_attachment',
      actorUserId: adminUser.id,
      attachmentId: attachment.id,
      messageId: attachment.messageId,
      route: request.nextUrl.pathname,
      requestId: request.headers.get('x-request-id') ?? 'unavailable',
    });

    // Short-lived, always an attachment, and a neutral content type unless the stored type is safe to render.
    const downloadUrl = await getSignedDownloadUrl(attachment.fileUrl, SIGNED_URL_TTL_SECONDS, {
      downloadFileName: attachment.fileName,
      contentType: servedContentType(attachment.fileType),
    });

    const response = NextResponse.json({
      id: attachment.id,
      file_name: attachment.fileName,
      file_type: attachment.fileType,
      file_size: attachment.fileSize,
      download_url: downloadUrl,
    });
    response.headers.set('Cache-Control', 'no-store');
    return response;
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.messages.attachments.error', error: error });
    return NextResponse.json({ error: 'Failed to get attachment URL' }, { status: 500 });
  }
}

// DELETE - Delete attachment
export async function DELETE(request: NextRequest) {
  try {
    const adminUser = await requireCapability('messages:write');
    if (!adminUser) {
      return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 401 }));
    }

    const { searchParams } = new URL(request.url);
    const attachmentId = searchParams.get('id');

    if (!attachmentId) {
      return NextResponse.json({ error: 'Attachment ID is required' }, { status: 400 });
    }

    // Get attachment
    const [attachment] = await db
      .select()
      .from(messageAttachments)
      .where(eq(messageAttachments.id, attachmentId))
      .limit(1);

    if (!attachment) {
      return NextResponse.json({ error: 'Attachment not found' }, { status: 404 });
    }

    // Row and audit entry go together in one transaction: no unaudited deletion and no audit row for a rolled-back one.
    await db.transaction(async (tx) => {
      await tx.delete(messageAttachments).where(eq(messageAttachments.id, attachmentId));
      await recordAdminActivity(tx, {
        actorUserId: adminUser.id,
        action: 'message_attachment.deleted',
        subjectType: 'message_attachment',
        subjectId: attachmentId,
        metadata: { messageId: attachment.messageId },
      });
    });

    // The stored file goes only after the rows are gone; a failed R2 delete leaves an orphan, never a dangling row.
    try {
      await deleteFromR2(attachment.fileUrl);
    } catch (r2Error) {
      logServerEvent({ level: 'error', event: 'server.app.api.admin.messages.attachments.error', error: r2Error });
    }

    return NextResponse.json({ message: 'Attachment deleted successfully' });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.messages.attachments.error', error: error });
    return NextResponse.json({ error: 'Failed to delete attachment' }, { status: 500 });
  }
}
