import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/db/client';
import { clients, tasks } from '@/db/schema';
import { auth } from '@/lib/auth';
import { headers } from 'next/headers';
import { and, asc, eq, ilike, or } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import { uploadClientDocument } from '@/lib/client-documents/store';
import { mapLegacyFileType } from '@/lib/client-documents/legacy-mapping';
import { contentMatchesDeclaredType } from '@/lib/client-documents/file-safety';
import { onCreditReportImported } from '@/lib/client-requests/hooks';
import { uploadLimiter } from '@/lib/rate-limit';
import { rateLimited } from '@/lib/rate-limit-middleware';
import { logServerEvent } from '@/lib/server-logger';
import { readFormData, requiredFile } from '@/lib/request-validation';

const MAX_FILE_SIZE = 10 * 1024 * 1024;
const ALLOWED_DOCUMENT_TYPES = new Set([
  'identity_document',
  'id_document',
  'proof_of_address',
  'credit_report',
  'dispute_letter',
  'correspondence',
  'other',
]);
// No HTML: a client file must never be a page that could render in a staff browser.
const ALLOWED_MIME_TYPES = new Set([
  'application/pdf',
  'text/plain',
  'image/jpeg',
  'image/png',
  'image/gif',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
]);

async function getAuthenticatedUser() {
  const session = await auth.api.getSession({
    headers: await headers(),
  });
  
  if (!session?.user?.id) {
    return null;
  }
  
  return session.user;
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
    if (!ALLOWED_DOCUMENT_TYPES.has(fileType)) {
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

    // Validate file type (allow common document types)
    if (!ALLOWED_MIME_TYPES.has(file.type)) {
      return NextResponse.json({ 
        error: 'Invalid file type. Allowed: PDF, TXT, images, Word documents.' 
      }, { status: 400 });
    }

    // Validate file size (10MB max)
    if (file.size > MAX_FILE_SIZE) {
      return NextResponse.json({ error: 'File too large. Maximum size is 10MB.' }, { status: 400 });
    }

    // The browser-declared type is not trusted: the leading bytes must match it.
    const buffer = Buffer.from(await file.arrayBuffer());
    if (!contentMatchesDeclaredType(buffer, file.type)) {
      return NextResponse.json({ error: 'The file content does not match its type.' }, { status: 400 });
    }

    // Find the user's client record; documents belong to the client, not to a legacy case.
    const [clientRecord] = await db
      .select({ id: clients.id })
      .from(clients)
      .where(eq(clients.userId, user.id))
      // Oldest client first, the same rule migration 0059 used to place legacy documents.
      .orderBy(asc(clients.createdAt), asc(clients.id))
      .limit(1);

    if (!clientRecord) {
      return NextResponse.json({ 
        error: 'No active case found. Please contact support.' 
      }, { status: 400 });
    }

    const now = new Date();
    const documentType = mapLegacyFileType(fileType);
    const created = await uploadClientDocument({
      clientId: clientRecord.id,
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
      await onCreditReportImported(clientRecord.id, null, now, 'client');
    }

    // Automatically create an internal review task and complete any matching client-facing upload tasks
    try {
      const clientId = clientRecord.id;

      // Create an internal task for the team to review this document
      // id_document and identity_document both map to government_id.
      const isIdentityDocument = documentType === 'government_id';
      const humanType =
        fileType === 'credit_report'
          ? 'credit report'
          : isIdentityDocument
            ? 'ID document'
            : fileType === 'dispute_letter'
              ? 'dispute letter'
              : fileType === 'correspondence'
                ? 'correspondence'
                : 'document';

      const reviewTaskId = randomUUID();

      await db.insert(tasks).values({
        id: reviewTaskId,
        clientId,
        assigneeId: null,
        createdById: null,
        title: `Review client ${humanType}`,
        description: `Automatically created when the client uploaded ${file.name}.`,
        status: 'todo',
        priority: isIdentityDocument ? 'high' : 'medium',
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
      error: error instanceof Error ? error.message : 'Failed to upload document' 
    }, { status: 500 });
  }
}

export const POST = rateLimited(uploadLimiter)(postHandler);
