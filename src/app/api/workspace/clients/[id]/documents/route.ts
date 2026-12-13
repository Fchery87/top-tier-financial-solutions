import { NextRequest, NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { clients } from '@/db/schema';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { listClientDocuments } from '@/lib/client-documents/store';
import { handleStaffDocumentUpload } from '@/lib/client-documents/staff-upload';
import { logServerEvent } from '@/lib/server-logger';
import { uploadLimiter } from '@/lib/rate-limit';
import { rateLimited } from '@/lib/rate-limit-middleware';

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(_request: NextRequest, context: RouteContext) {
  const adminUser = await requireCapability('clients:read');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }
  const { id } = await context.params;

  try {
    const [client] = await db.select({ id: clients.id }).from(clients).where(eq(clients.id, id)).limit(1);
    if (!client) {
      return NextResponse.json({ error: 'Client not found' }, { status: 404 });
    }
    const documents = await listClientDocuments(id);
    return NextResponse.json({
      items: documents.map((doc) => ({
        id: doc.id,
        document_type: doc.documentType,
        file_name: doc.fileName,
        file_size: doc.fileSize,
        mime_type: doc.mimeType,
        uploaded_by_kind: doc.uploadedByKind,
        review_status: doc.reviewStatus,
        rejection_reason: doc.rejectionReason,
        reviewed_at: doc.reviewedAt?.toISOString() ?? null,
        created_at: doc.createdAt?.toISOString() ?? null,
      })),
    });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.workspace.clients.documents.list.error', error });
    return NextResponse.json({ error: 'Failed to fetch documents' }, { status: 500 });
  }
}

async function postHandler(request: NextRequest, context: RouteContext) {
  const adminUser = await requireCapability('clients:write');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }
  const { id } = await context.params;
  return handleStaffDocumentUpload(request, adminUser, id);
}

export const POST = rateLimited(uploadLimiter)(postHandler);
