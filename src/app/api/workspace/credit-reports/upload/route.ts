import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/db/client';
import { clients } from '@/db/schema';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { eq } from 'drizzle-orm';
import { fileUploadConnector } from '@/lib/credit-report-connectors/file-upload';
import { importCreditReport } from '@/lib/credit-report-connectors/import';
import { ConnectorInputError, DuplicateReportError } from '@/lib/credit-report-connectors/types';
import { uploadLimiter } from '@/lib/rate-limit';
import { rateLimited } from '@/lib/rate-limit-middleware';
import { readFormData, requiredFile } from '@/lib/request-validation';
import { logServerEvent } from '@/lib/server-logger';

async function postHandler(request: NextRequest) {
  const adminUser = await requireCapability('disputes:write');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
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
    if (file.size === 0) {
      return NextResponse.json({ error: 'The file is empty' }, { status: 400 });
    }

    const rawClientId = parsedForm.data.get('client_id');
    if (rawClientId !== null && typeof rawClientId !== 'string') {
      return NextResponse.json({ error: 'Client ID must be text' }, { status: 400 });
    }
    const clientId = rawClientId ?? '';
    if (!clientId) {
      return NextResponse.json({ error: 'Client ID is required' }, { status: 400 });
    }

    const rawBureau = parsedForm.data.get('bureau');
    const rawReportDate = parsedForm.data.get('report_date');
    // Refused, not ignored: a dropped value would store the report under the wrong bureau or without its date.
    if (rawBureau !== null && typeof rawBureau !== 'string') {
      return NextResponse.json({ error: 'Bureau must be text' }, { status: 400 });
    }
    if (rawReportDate !== null && typeof rawReportDate !== 'string') {
      return NextResponse.json({ error: 'Report date must be text' }, { status: 400 });
    }
    const bureau = rawBureau || 'combined';
    const reportDateStr = rawReportDate ?? '';
    // Optional checkbox value: 'true' marks a free annual disclosure (45-day reinvestigation clock).
    const isAnnualDisclosure = parsedForm.data.get('is_annual_disclosure') === 'true';

    // Verify client exists
    const [clientExists] = await db
      .select({ id: clients.id })
      .from(clients)
      .where(eq(clients.id, clientId))
      .limit(1);

    if (!clientExists) {
      return NextResponse.json({ error: 'Client not found' }, { status: 404 });
    }

    try {
      const reportFile = await fileUploadConnector.ingestUpload!({
        file,
        bureau: bureau || null,
        reportDate: reportDateStr || null,
        isAnnualDisclosure,
      });
      const now = new Date();
      const imported = await importCreditReport({
        clientId,
        engagementId: null,
        connectorId: fileUploadConnector.id,
        file: reportFile,
        now,
      });

      return NextResponse.json({
        id: imported.id,
        file_name: imported.fileName,
        file_type: imported.fileType,
        file_size: imported.fileSize,
        bureau: imported.bureau,
        parse_status: imported.parseStatus,
        is_annual_disclosure: reportFile.isAnnualDisclosure ?? false,
        uploaded_at: imported.uploadedAt.toISOString(),
      }, { status: 201 });
    } catch (error) {
      if (error instanceof ConnectorInputError) {
        // A duplicate carries the same code as the parse route so the UI can tell it from any other 409.
        return NextResponse.json(
          error instanceof DuplicateReportError ? { code: 'DUPLICATE_REPORT', error: error.message } : { error: error.message },
          { status: error.status },
        );
      }
      throw error;
    }
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.credit.reports.upload.error', error: error });
    return NextResponse.json({ error: 'Failed to upload credit report' }, { status: 500 });
  }
}

export const POST = rateLimited(uploadLimiter)(postHandler);
