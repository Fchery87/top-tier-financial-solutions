import { NextRequest, NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { clients } from '@/db/schema';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { uploadLimiter } from '@/lib/rate-limit';
import { rateLimited } from '@/lib/rate-limit-middleware';
import { uploadClientDocument } from '@/lib/client-documents/store';
import { mapLegacyFileType } from '@/lib/client-documents/legacy-mapping';
import { contentMatchesDeclaredType, DOCUMENT_UPLOAD_MIME_TYPES } from '@/lib/client-documents/file-safety';
import { logServerEvent } from '@/lib/server-logger';
import { hasDisallowedEncryptedInput, isUploadedFile, PLAIN_TEXT_INPUT_ERROR, readFormData } from '@/lib/request-validation';

const MAX_FILE_SIZE = 10 * 1024 * 1024;
const MAX_FILES_PER_UPLOAD = 20;
// No HTML: evidence must never be a page that could render in a staff browser.
const ALLOWED_MIME_TYPES = DOCUMENT_UPLOAD_MIME_TYPES;
const ALLOWED_DOCUMENT_TYPES = new Set([
  'id_document',
  'proof_of_address',
  'police_report',
  'ftc_identity_theft_report',
  'bank_statement',
  'payment_receipt',
  'correspondence',
  'credit_report',
  'dispute_letter',
  'other',
]);

type FormTextResult =
  | { kind: 'missing' }
  | { kind: 'invalid' }
  | { kind: 'valid'; value: string };

type FilesResult =
  | { kind: 'missing' }
  | { kind: 'invalid' }
  | { kind: 'too_many' }
  | { kind: 'valid'; files: File[] };

function readText(formData: FormData, name: string): FormTextResult {
  const value = formData.get(name);
  if (value === null || (typeof value === 'string' && !value.trim())) {
    return { kind: 'missing' };
  }
  if (typeof value !== 'string') {
    return { kind: 'invalid' };
  }
  return { kind: 'valid', value: value.trim() };
}

function readFirstText(formData: FormData, names: string[]): FormTextResult {
  for (const name of names) {
    if (formData.has(name)) {
      return readText(formData, name);
    }
  }
  return { kind: 'missing' };
}

function readFiles(formData: FormData): FilesResult {
  const singleFile = formData.get('file');
  const files = formData.getAll('files');
  const candidates = singleFile === null ? files : [singleFile, ...files];
  if (candidates.length === 0) {
    return { kind: 'missing' };
  }
  if (candidates.length > MAX_FILES_PER_UPLOAD) {
    return { kind: 'too_many' };
  }
  if (candidates.some((candidate) => !isUploadedFile(candidate))) {
    return { kind: 'invalid' };
  }
  return { kind: 'valid', files: candidates.filter(isUploadedFile) };
}

async function postHandler(request: NextRequest) {
  const adminUser = await requireCapability('disputes:write');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
  }

  try {
    const parsedForm = await readFormData(request);
    if (parsedForm.kind !== 'valid') {
      return NextResponse.json({ error: 'Invalid upload form' }, { status: 400 });
    }
    const clientIdResult = readFirstText(parsedForm.data, ['client_id', 'clientId']);
    if (clientIdResult.kind === 'invalid') {
      return NextResponse.json({ error: 'Client ID must be text' }, { status: 400 });
    }
    if (clientIdResult.kind === 'missing') {
      return NextResponse.json({ error: 'Client ID is required' }, { status: 400 });
    }
    const clientId = clientIdResult.value;
    if (clientId.length > 128) {
      return NextResponse.json({ error: 'Client ID is too long' }, { status: 400 });
    }

    const fileTypeResult = readFirstText(parsedForm.data, ['file_type', 'fileType']);
    if (fileTypeResult.kind === 'invalid') {
      return NextResponse.json({ error: 'Document type must be text' }, { status: 400 });
    }
    const fileType = fileTypeResult.kind === 'valid' ? fileTypeResult.value : 'other';
    if (fileType.length > 50) {
      return NextResponse.json({ error: 'Invalid document type' }, { status: 400 });
    }

    if (!ALLOWED_DOCUMENT_TYPES.has(fileType)) {
      return NextResponse.json({ error: 'Invalid document type' }, { status: 400 });
    }

    const notesResult = readText(parsedForm.data, 'notes');
    if (notesResult.kind === 'invalid') {
      return NextResponse.json({ error: 'Notes must be text' }, { status: 400 });
    }
    const notes = notesResult.kind === 'valid' ? notesResult.value : null;
    if (notes !== null && notes.length > 5_000) {
      return NextResponse.json({ error: 'Notes are too long' }, { status: 400 });
    }
    if (hasDisallowedEncryptedInput(notes)) {
      return NextResponse.json({ error: PLAIN_TEXT_INPUT_ERROR }, { status: 400 });
    }

    const filesResult = readFiles(parsedForm.data);
    if (filesResult.kind === 'too_many') {
      return NextResponse.json({ error: 'A maximum of 20 files may be uploaded at once' }, { status: 400 });
    }
    if (filesResult.kind === 'invalid') {
      return NextResponse.json({ error: 'Each evidence field must contain a file' }, { status: 400 });
    }
    if (filesResult.kind === 'missing') {
      return NextResponse.json({ error: 'At least one file is required' }, { status: 400 });
    }
    const files = filesResult.files;

    if (files.some((file) => file.name.trim().length === 0 || file.name.length > 255)) {
      return NextResponse.json({ error: 'Invalid document metadata' }, { status: 400 });
    }

    const invalidFile = files.find((file) => !ALLOWED_MIME_TYPES.has(file.type) || file.size > MAX_FILE_SIZE);
    if (invalidFile) {
      return NextResponse.json({
        error: !ALLOWED_MIME_TYPES.has(invalidFile.type)
          ? 'Invalid file type. Allowed: PDF, TXT, images, Word documents.'
          : 'File too large. Maximum size is 10MB.',
      }, { status: 400 });
    }

    // The browser-declared type is not trusted: each file's leading bytes must match it.
    const buffers = await Promise.all(files.map(async (file) => Buffer.from(await file.arrayBuffer())));
    if (buffers.some((buffer, index) => !contentMatchesDeclaredType(buffer, files[index].type))) {
      return NextResponse.json({ error: 'The file content does not match its type.' }, { status: 400 });
    }

    const [client] = await db
      .select({ id: clients.id })
      .from(clients)
      .where(eq(clients.id, clientId))
      .limit(1);

    if (!client) {
      return NextResponse.json({ error: 'Client not found' }, { status: 404 });
    }

    // Evidence goes into the one documents table as an accepted staff upload, so an ID or proof of
    // address uploaded here counts toward the Compliance Gate. The finer evidence code (police_report,
    // bank_statement, ...) is kept in evidence_type for the evidence picker and letter enclosures.
    const documentType = mapLegacyFileType(fileType);
    const now = new Date();
    const documents = await Promise.all(files.map(async (file, index) => {
      const created = await uploadClientDocument({
        clientId: client.id,
        documentType,
        evidenceType: fileType === documentType ? null : fileType,
        file: { buffer: buffers[index], name: file.name, type: file.type, size: file.size },
        uploadedByKind: 'staff',
        uploadedById: adminUser.id,
        notes,
        now,
      });

      return {
        id: created.id,
        client_id: clientId,
        file_name: file.name,
        file_type: fileType,
        file_url: created.storageKey,
        file_size: file.size,
        uploaded_by: 'admin',
        notes,
        created_at: now.toISOString(),
      };
    }));

    return NextResponse.json({
      documents,
      ...(documents.length === 1 ? documents[0] : {}),
    }, { status: 201 });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.disputes.evidence.upload.error', error: error });
    return NextResponse.json({ error: 'Failed to upload evidence documents' }, { status: 500 });
  }
}

export const POST = rateLimited(uploadLimiter)(postHandler);
