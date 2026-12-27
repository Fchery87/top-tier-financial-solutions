import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/db/client';
import { findPortalClientId } from '@/lib/portal/client';
import { tasks } from '@/db/schema';
import { and, eq, ilike, or } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import { uploadClientDocument } from '@/lib/client-documents/store';
import { mapLegacyFileType } from '@/lib/client-documents/legacy-mapping';
import { contentMatchesDeclaredType } from '@/lib/client-documents/file-safety';
import {
  allowedPortalUploadMimeTypes,
  isPortalUploadType,
  PORTAL_UPLOAD_MAX_BYTES,
  portalUploadTypeError,
} from '@/lib/client-documents/portal-upload-types';
import { onCreditReportImported } from '@/lib/client-requests/hooks';
import { uploadLimiter } from '@/lib/rate-limit';
import { rateLimited } from '@/lib/rate-limit-middleware';
import { logServerEvent } from '@/lib/server-logger';
import { hasDisallowedEncryptedInput, PLAIN_TEXT_INPUT_ERROR, readFormData, requiredFile } from '@/lib/request-validation';
import { getPortalSessionUser } from '@/lib/portal-session';

// How the internal review task names each stored document type.
const REVIEW_TASK_NOUN: Partial<Record<string, string>> = {
  credit_report: 'credit report',
  government_id: 'ID document',
  ssn_card: 'Social Security card',
  proof_of_address: 'proof of address',
  correspondence: 'correspondence',
};

// One shared list of portal document types and, per type, the allowed MIME types (identity documents: images and
// PDFs only). No HTML anywhere: a client file must never be a page that could render in a staff browser.
async function getAuthenticatedUser() {
  return getPortalSessionUser();
}

async function postHandler(request: NextRequest) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const parsedForm = await readFormData(request);
    if (parsedForm.kind !== 'valid') {
      return NextResponse.json({ error: 'Invalid upload form' }, { status: 400 });
    }
    const fileResult = requiredFile(parsedForm.data, 'file');
    if (fileResult.kind !== 'valid') {
      return NextResponse.json({ error: 'No file provided' }, { status: 400 });
    }
    const file = fileResult.data;
    const fileTypeEntry = parsedForm.data.get('file_type');
    if (fileTypeEntry !== null && typeof fileTypeEntry !== 'string') {
      return NextResponse.json({ error: 'Document type must be text' }, { status: 400 });
    }
    const fileType = fileTypeEntry?.trim() || 'other';
    if (!isPortalUploadType(fileType)) {
      return NextResponse.json({ error: 'Invalid document type' }, { status: 400 });
    }
    const notesEntry = parsedForm.data.get('notes');
    if (notesEntry !== null && typeof notesEntry !== 'string') {
      return NextResponse.json({ error: 'Notes must be text' }, { status: 400 });
    }
    const notes = notesEntry?.trim() || '';
    if (notes.length > 5_000 || file.name.trim().length === 0 || file.name.length > 255) {
      return NextResponse.json({ error: 'Invalid document metadata' }, { status: 400 });
    }
    if (hasDisallowedEncryptedInput(notes)) {
      return NextResponse.json({ error: PLAIN_TEXT_INPUT_ERROR }, { status: 400 });
    }

    // Validate file type (allow common document types)
    if (!allowedPortalUploadMimeTypes(fileType).has(file.type)) {
      return NextResponse.json({ error: portalUploadTypeError(fileType) }, { status: 400 });
    }

    // Validate file size (10MB max)
    if (file.size > PORTAL_UPLOAD_MAX_BYTES) {
      return NextResponse.json({ error: 'File too large. Maximum size is 10MB.' }, { status: 400 });
    }

    // The browser-declared type is not trusted: the leading bytes must match it.
    const buffer = Buffer.from(await file.arrayBuffer());
    if (!contentMatchesDeclaredType(buffer, file.type)) {
      return NextResponse.json({ error: 'The file content does not match its type.' }, { status: 400 });
    }

    // Find the user's client record; documents belong to the client, not to a legacy case.
    const clientId = await findPortalClientId(user.id);

    if (!clientId) {
      return NextResponse.json({ 
        error: 'No active service engagement found. Please contact support.' 
      }, { status: 400 });
    }

    const now = new Date();
    const documentType = mapLegacyFileType(fileType);
    const created = await uploadClientDocument({
      clientId: clientId,
      documentType,
      file: { buffer, name: file.name, type: file.type, size: file.size },
      uploadedByKind: 'client',
      uploadedById: user.id,
      notes: notes || null,
      now,
    });

    // The client did what a re-import reminder asks: stop reminding. Staff still review and import the file.
    // The hook catches and logs its own failure, so it can never fail the upload.
    if (documentType === 'credit_report') {
      await onCreditReportImported(clientId, null, now, 'client');
    }

    // Automatically create an internal review task and complete any matching client-facing upload tasks
    try {
      // Create an internal task for the team to review this document
      // id_document and identity_document both map to government_id.
      const isIdentityDocument = documentType === 'government_id';
      // A Social Security card is as sensitive as an ID: high priority, staff-only review.
      const isHighPriority = isIdentityDocument || documentType === 'ssn_card';
      const humanType = fileType === 'dispute_letter' ? 'dispute letter' : REVIEW_TASK_NOUN[documentType] ?? 'document';

      const reviewTaskId = randomUUID();

      await db.insert(tasks).values({
        id: reviewTaskId,
        clientId,
        assigneeId: null,
        createdById: null,
        title: `Review client ${humanType}`,
        // Never the client-supplied file name: it would reach a staff task. The type and id are ours.
        description: `Automatically created when the client uploaded a document (type ${documentType}, document ${created.id}).`,
        status: 'todo',
        priority: isHighPriority ? 'high' : 'medium',
        dueDate: null,
        completedAt: null,
        visibleToClient: false,
        isBlocking: false,
        createdAt: now,
        updatedAt: now,
      });

      // Auto-complete any open client-facing "upload" tasks matching this file type
      const uploadTitlePatterns: string[] = [];
      if (fileType === 'credit_report') {
        uploadTitlePatterns.push('%credit report%');
      } else if (isIdentityDocument) {
        uploadTitlePatterns.push('%id document%', '%photo id%', '%government id%');
      }

      if (uploadTitlePatterns.length > 0) {
        const statusNotDone = or(
          eq(tasks.status, 'todo'),
          eq(tasks.status, 'in_progress'),
          eq(tasks.status, 'review'),
        );

        const titleCondition = or(
          ...uploadTitlePatterns.map((pattern) => ilike(tasks.title, pattern)),
        );

        await db
          .update(tasks)
          .set({ status: 'done', completedAt: now, updatedAt: now })
          .where(
            and(
              eq(tasks.clientId, clientId),
              eq(tasks.visibleToClient, true),
              statusNotDone,
              titleCondition,
            ),
          );
      }
    } catch (taskError) {
      // Task automation should never block document upload
      logServerEvent({ level: 'error', event: 'server.app.api.portal.documents.upload.error', error: taskError });
    }

    return NextResponse.json({
      id: created.id,
      file_name: file.name,
      file_type: fileType,
      document_type: documentType,
      file_size: file.size,
      uploaded_by: 'client',
      review_status: created.reviewStatus,
      notes,
      created_at: now.toISOString(),
    }, { status: 201 });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.portal.documents.upload.error', error: error });
    return NextResponse.json({ 
      error: 'Failed to upload document'
    }, { status: 500 });
  }
}

export const POST = rateLimited(uploadLimiter)(postHandler);
