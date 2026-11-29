import { NextRequest, NextResponse } from 'next/server';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { db } from '@/db/client';
import { clients } from '@/db/schema';
import { eq } from 'drizzle-orm';
import { listEvidenceDocuments } from '@/lib/client-documents/evidence';
import { getEvidenceRequirements } from '@/lib/dispute-evidence';
import { logServerEvent } from '@/lib/server-logger';

// GET /api/workspace/disputes/evidence?clientId=xxx&documentTypes=id_document,proof_of_address
// Returns client documents filtered by optional document types
export async function GET(request: NextRequest) {
  const adminUser = await requireCapability('disputes:read');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }

  const { searchParams } = new URL(request.url);
  const clientId = searchParams.get('clientId');
  const documentTypesParam = searchParams.get('documentTypes');
  const reasonCodesParam = searchParams.get('reasonCodes');

  if (!clientId) {
    return NextResponse.json(
      { error: 'clientId is required' },
      { status: 400 }
    );
  }

  try {
    const [client] = await db
      .select({ id: clients.id, userId: clients.userId })
      .from(clients)
      .where(eq(clients.id, clientId))
      .limit(1);

    if (!client) {
      return NextResponse.json({ error: 'Client not found' }, { status: 404 });
    }

    // New uploads (client_identity_documents, never rejected ones) plus legacy client_documents.
    const documents = await listEvidenceDocuments(client);

    // Parse document types filter
    const filterTypes: string[] = documentTypesParam 
      ? documentTypesParam.split(',').map(t => t.trim())
      : [];

    // Filter by document types if specified
    let filteredDocuments = documents;
    if (filterTypes.length > 0) {
      filteredDocuments = documents.filter(doc => 
        doc.fileType && filterTypes.includes(doc.fileType)
      );
    }

    // Get evidence requirements if reason codes provided
    let evidenceRequirements = null;
    if (reasonCodesParam) {
      const reasonCodes = reasonCodesParam.split(',').map(c => c.trim());
      evidenceRequirements = getEvidenceRequirements(reasonCodes);
    }

    return NextResponse.json({
      documents: filteredDocuments.map(doc => ({
        id: doc.id,
        file_name: doc.fileName,
        file_type: doc.fileType,
        file_url: doc.fileUrl,
        file_size: doc.fileSize,
        uploaded_by: doc.uploadedBy,
        notes: doc.notes,
        created_at: doc.createdAt?.toISOString(),
      })),
      total: filteredDocuments.length,
      evidence_requirements: evidenceRequirements,
      available_document_types: [
        { code: 'id_document', label: 'Government ID (Driver\'s License, Passport, etc.)' },
        { code: 'proof_of_address', label: 'Proof of Address (Utility Bill, Bank Statement)' },
        { code: 'police_report', label: 'Police Report' },
        { code: 'ftc_identity_theft_report', label: 'FTC Identity Theft Report' },
        { code: 'bank_statement', label: 'Bank Statement' },
        { code: 'payment_receipt', label: 'Payment Receipt or Confirmation' },
        { code: 'correspondence', label: 'Creditor/Bureau Correspondence' },
        { code: 'credit_report', label: 'Credit Report' },
        { code: 'dispute_letter', label: 'Previous Dispute Letter' },
        { code: 'other', label: 'Other Supporting Document' },
      ],
    });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.disputes.evidence.error', error: error });
    return NextResponse.json(
      { error: 'Failed to fetch evidence documents' },
      { status: 500 }
    );
  }
}
