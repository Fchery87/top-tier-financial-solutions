import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/db/client';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { isInlineViewable, servedContentType } from '@/lib/client-documents/file-safety';
import { findClientDocumentForDownload } from '@/lib/client-documents/store';
import { isControlledEvidenceDocumentKey } from '@/lib/evidence-documents';
import { getSignedDownloadUrl } from '@/lib/r2-storage';
import { recordSensitiveRead } from '@/lib/sensitive-read-audit';
import { logServerEvent } from '@/lib/server-logger';

type RouteContext = { params: Promise<{ id: string; documentId: string }> };

/** Identity documents are short-lived: the signed link is only good long enough to open the file. */
const SIGNED_URL_TTL_SECONDS = 60;

/**
 * Redirects to a short-lived signed URL for one identity document. The document must belong to the client in the URL,
 * so a staff member cannot reach another client's file by swapping the document id. Every download is audited.
 *
 * Client files are untrusted. Only a PDF, JPEG or PNG may open inline ("View"); every other file is served as an
 * attachment with `application/octet-stream`, whatever was asked for, so an uploaded page never renders.
 */
export async function GET(request: NextRequest, context: RouteContext) {
  const adminUser = await requireCapability('clients:read');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }
  const { id, documentId } = await context.params;

  try {
    const document = await findClientDocumentForDownload(id, documentId);
    // A value that is not one of our storage keys (a legacy URL, say) cannot be signed; fail before auditing.
    if (!document || !isControlledEvidenceDocumentKey(document.key)) {
      return NextResponse.json({ error: 'Document not found' }, { status: 404 });
    }
    await recordSensitiveRead(db, {
      kind: 'client_document',
      actorUserId: adminUser.id,
      clientId: id,
      documentId,
      route: request.nextUrl.pathname,
      requestId: request.headers.get('x-request-id') ?? 'unavailable',
    });
    const inline = request.nextUrl.searchParams.get('disposition') !== 'attachment' && isInlineViewable(document.mimeType);
    const url = await getSignedDownloadUrl(document.key, SIGNED_URL_TTL_SECONDS, {
      ...(inline ? {} : { downloadFileName: document.fileName }),
      contentType: servedContentType(document.mimeType),
    });
    const response = NextResponse.redirect(url, 302);
    response.headers.set('Cache-Control', 'no-store');
    return response;
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.workspace.clients.documents.download.error', error });
    return NextResponse.json({ error: 'Failed to open document' }, { status: 500 });
  }
}
