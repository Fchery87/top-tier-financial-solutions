import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { db } from '@/db/client';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { recordAdminActivity } from '@/lib/admin-activity';
import { logServerEvent } from '@/lib/server-logger';
import { readJsonBody } from '@/lib/request-validation';
import { getCompanyDetails, saveCompanyDetails, type CompanyDetails } from '@/lib/company-details';

const MAX_ADDRESS_LENGTH = 500;
const MAX_PHONE_LENGTH = 40;

// Address may include standard line breaks (\n or \r\n normalized to \n), never other control characters.
const ADDRESS_CONTROL_CHARS = /[\x00-\x09\x0b-\x1f\x7f]/;
// Phone must be single-line with no control characters.
const PHONE_CONTROL_CHARS = /[\x00-\x1f\x7f]/;

const companyAddressSchema = z
  .string()
  .transform((value) => value.replace(/\r\n/g, '\n'))
  .refine((value) => !ADDRESS_CONTROL_CHARS.test(value), {
    message: 'Address contains invalid characters',
  })
  .transform((value) => value.trim())
  .refine((value) => value.length <= MAX_ADDRESS_LENGTH, {
    message: `Address must be ${MAX_ADDRESS_LENGTH} characters or fewer`,
  });

const companyPhoneSchema = z
  .string()
  .refine((value) => !PHONE_CONTROL_CHARS.test(value), {
    message: 'Phone contains invalid characters',
  })
  .transform((value) => value.trim())
  .refine((value) => value.length <= MAX_PHONE_LENGTH, {
    message: `Phone must be ${MAX_PHONE_LENGTH} characters or fewer`,
  });

const companyDetailsUpdateSchema = z
  .object({
    address: companyAddressSchema.optional(),
    phone: companyPhoneSchema.optional(),
  })
  .strict()
  .refine((data) => data.address !== undefined || data.phone !== undefined, {
    message: 'Provide at least one field to update',
  });

/**
 * GET /api/workspace/settings/company
 * Returns the company mailing address and phone number.
 */
export async function GET(_request: NextRequest) {
  const adminUser = await requireCapability('settings:read');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
  }

  try {
    const details = await getCompanyDetails();
    return NextResponse.json(details);
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.workspace.settings.company.error', error });
    return NextResponse.json({ error: 'Failed to fetch company details' }, { status: 500 });
  }
}

/**
 * PUT /api/workspace/settings/company
 * Updates or clears company mailing address and phone number.
 */
export async function PUT(request: NextRequest) {
  const adminUser = await requireCapability('settings:write');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
  }

  try {
    const parsed = await readJsonBody(request, companyDetailsUpdateSchema);
    if (parsed.kind !== 'valid') {
      return NextResponse.json({ error: 'Invalid company details' }, { status: 400 });
    }

    const updates: Partial<CompanyDetails> = {};
    if (parsed.data.address !== undefined) {
      updates.address = parsed.data.address;
    }
    if (parsed.data.phone !== undefined) {
      updates.phone = parsed.data.phone;
    }

    const changedFields = Object.keys(updates).sort();
    await db.transaction(async (tx) => {
      await saveCompanyDetails(updates, adminUser.id, tx);
      await recordAdminActivity(tx, {
        actorUserId: adminUser.id,
        action: 'settings.company.updated',
        subjectType: 'settings',
        subjectId: 'company',
        metadata: { changedFields },
      });
    });

    const details = await getCompanyDetails();
    return NextResponse.json({
      success: true,
      address: details.address,
      phone: details.phone,
    });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.workspace.settings.company.error', error });
    return NextResponse.json({ error: 'Failed to update company details' }, { status: 500 });
  }
}
