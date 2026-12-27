import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { analyzeCreditReport } from '@/lib/credit-analysis';
import { ReportBusyError } from '@/lib/credit-report-claim';
import { ReparseConflict } from '@/lib/report-reparse';
import { PdfTooLargeError, ScannedPdfError } from '@/lib/parsers/pdf-text';
import { hasLiveReparseDuplicate } from '@/lib/report-reparse-store';
import { uniqueViolationConstraint } from '@/lib/unique-violation';
import { logServerEvent } from '@/lib/server-logger';
import { sensitiveLimiter } from '@/lib/rate-limit';
import { rateLimited } from '@/lib/rate-limit-middleware';
import { readJsonBody, validationErrorResponse } from '@/lib/request-validation';

const parseBodySchema = z.object({}).strict();

async function postHandler(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const adminUser = await requireCapability('disputes:write');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }

  let rawBody: string;
  try {
    rawBody = await request.text();
  } catch {
    return NextResponse.json({ error: 'Invalid request payload' }, { status: 400 });
  }

  if (rawBody.trim().length > 0) {
    const parsed = await readJsonBody(
      new Request('http://localhost', { method: 'POST', body: rawBody }),
      parseBodySchema,
    );
    if (parsed.kind !== 'valid') {
      return validationErrorResponse(parsed);
    }
  }

  const { id } = await params;

  const duplicateResponse = () => NextResponse.json(
    { code: 'DUPLICATE_REPORT', error: 'A newer upload of this file already exists for this client, so this report cannot be parsed again.' },
    { status: 409 },
  );

  try {
    // A failed or rejected report does not count toward the one-live-copy rule; parsing it again would
    // make it count, so refuse before doing any work when a live copy already exists.
    if (await hasLiveReparseDuplicate(id)) return duplicateResponse();

    await analyzeCreditReport(id);
    return NextResponse.json({ success: true, message: 'Credit report analyzed successfully' });
  } catch (error) {
    if (error instanceof ReparseConflict) {
      return NextResponse.json({ code: error.code, error: error.message }, { status: 409 });
    }
    if (error instanceof ScannedPdfError || error instanceof PdfTooLargeError) {
      return NextResponse.json({ code: error.code, error: error.message }, { status: 422 });
    }
    if (error instanceof ReportBusyError) {
      return NextResponse.json({ code: 'REPORT_PROCESSING', error: 'This report is already being processed. Try again in a few minutes.' }, { status: 409 });
    }
    // A concurrent upload took the one live slot between the check above and the parse.
    if (uniqueViolationConstraint(error) !== null) return duplicateResponse();
    logServerEvent({ level: 'error', event: 'server.app.api.admin.credit.reports.id.parse.error', error: error });
    return NextResponse.json(
      { error: 'Failed to parse credit report' },
      { status: 500 }
    );
  }
}

export const POST = rateLimited(sensitiveLimiter)(postHandler);
