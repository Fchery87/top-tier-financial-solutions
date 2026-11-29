import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/db/client';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { findClientDocumentStorageKey } from '@/lib/client-documents/store';
import { getSignedDownloadUrl } from '@/lib/r2-storage';
import { recordSensitiveRead } from '@/lib/sensitive-read-audit';
import { logServerEvent } from '@/lib/server-logger';

type RouteContext = { params: Promise<{ id: string; documentId: string }> };

/** Identity documents are short-lived: the signed link is only good long enough to open the file. */
const SIGNED_URL_TTL_SECONDS = 60;

/**
 * Redirects to a short-lived signed URL for one identity document. The document must belong to the client in the URL,
 * so a staff member cannot reach another client's file by swapping the document id. Every download is audited.
 */
export async function GET(request: NextRequest, context: RouteContext) {
  const adminUser = await requireCapability('clients:read');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }
  const { id, documentId } = await context.params;

  try {
    const key = await findClientDocumentStorageKey(id, documentId);
    if (!key) {
      return NextResponse.json({ error: 'Document not found' }, { status: 404 });
    }
    await recordSensitiveRead(db, {
      kind: 'client_document',
      actorUserId: adminUser.id,
      documentId,
      route: request.nextUrl.pathname,
      requestId: request.headers.get('x-request-id') ?? 'unavailable',
    });
    const url = await getSignedDownloadUrl(key, SIGNED_URL_TTL_SECONDS);
    const response = NextResponse.redirect(url, 302);
    response.headers.set('Cache-Control', 'no-store');
    return response;
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.workspace.clients.documents.download.error', error });
    return NextResponse.json({ error: 'Failed to open document' }, { status: 500 });
  }
}
