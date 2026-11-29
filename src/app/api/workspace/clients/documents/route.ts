import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/db/client';
import { clientIdentityDocuments } from '@/db/schema';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { eq } from 'drizzle-orm';
import { handleStaffDocumentUpload } from '@/lib/client-documents/staff-upload';
import { logServerEvent } from '@/lib/server-logger';

// POST - Staff upload (alias of /api/workspace/clients/[id]/documents; the client id comes from the form)
export async function POST(request: NextRequest) {
  const adminUser = await requireCapability('clients:write');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }
  return handleStaffDocumentUpload(request, adminUser, null);
}

// GET - List documents for a client
export async function GET(request: NextRequest) {
  const adminUser = await requireCapability('clients:read');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }

  const searchParams = request.nextUrl.searchParams;
  const clientId = searchParams.get('client_id');

  if (!clientId) {
    return NextResponse.json({ error: 'Client ID is required' }, { status: 400 });
  }

  try {
    const documents = await db
      .select()
      .from(clientIdentityDocuments)
      .where(eq(clientIdentityDocuments.clientId, clientId));

    return NextResponse.json({
      items: documents.map((doc) => ({
        id: doc.id,
        client_id: doc.clientId,
        document_type: doc.documentType,
        file_name: doc.fileName,
        file_url: doc.fileUrl,
        file_size: doc.fileSize,
        mime_type: doc.mimeType,
        uploaded_by_kind: doc.uploadedByKind,
        review_status: doc.reviewStatus,
        rejection_reason: doc.rejectionReason,
        reviewed_at: doc.reviewedAt?.toISOString() ?? null,
        notes: doc.notes,
        created_at: doc.createdAt?.toISOString(),
      })),
    });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.clients.documents.error', error: error });
    return NextResponse.json({ error: 'Failed to fetch documents' }, { status: 500 });
  }
}
