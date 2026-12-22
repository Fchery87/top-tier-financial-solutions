import { and, eq } from 'drizzle-orm';
import { NextResponse } from 'next/server';
import { db } from '@/db/client';
import { serviceEngagements } from '@/db/schema';

export const ENGAGEMENT_NOT_ACTIVE_CODE = 'ENGAGEMENT_NOT_ACTIVE';

export const ENGAGEMENT_REQUIRED_CODE = 'ENGAGEMENT_REQUIRED';

export const ENGAGEMENT_WRONG_SERVICE_CODE = 'ENGAGEMENT_WRONG_SERVICE';

type Executor = Pick<typeof db, 'select'>;

export const wrongServiceResponse = () =>
  NextResponse.json(
    { error: 'Disputes can only be tied to a credit restoration engagement', code: ENGAGEMENT_WRONG_SERVICE_CODE },
    { status: 409 },
  );

/**
 * The client's active CREDIT RESTORATION engagements. Dispute work is restoration work: another active engagement (for
 * example a credit audit that stayed open after the restoration engagement was cancelled in the CROA Cancellation
 * Window) must never gate or receive a dispute. The legacy-agreement helper keeps its own service-type-blind lookup.
 */
export async function activeRestorationEngagementIds(executor: Executor, clientId: string): Promise<string[]> {
  const rows = await executor
    .select({ id: serviceEngagements.id })
    .from(serviceEngagements)
    .where(and(
      eq(serviceEngagements.clientId, clientId),
      eq(serviceEngagements.status, 'active'),
      eq(serviceEngagements.serviceType, 'credit_restoration'),
    ));
  return rows.map((row) => row.id);
}

export async function soleActiveRestorationEngagementId(executor: Executor, clientId: string): Promise<string | null> {
  const active = await activeRestorationEngagementIds(executor, clientId);
  return active.length === 1 ? active[0] : null;
}

/**
 * An explicit engagement named on a dispute that is NOT being marked sent (a draft). It must exist and be the client's
 * own credit restoration engagement; it is never bound otherwise. Missing: 409 ENGAGEMENT_NOT_ACTIVE. Another client's:
 * 404 (never confirm it exists). The client's own non-restoration engagement: 409 ENGAGEMENT_WRONG_SERVICE. A draft may
 * name a non-active (for example closed) restoration engagement; the active check applies when it is marked sent.
 */
export async function engagementWrongServiceResponse(
  engagementId: string,
  clientId: string,
  /** The caller's transaction when it holds one: a second connection could never come free while it holds locks. */
  executor: Executor = db,
): Promise<NextResponse | null> {
  const [engagement] = await executor
    .select({ clientId: serviceEngagements.clientId, serviceType: serviceEngagements.serviceType })
    .from(serviceEngagements)
    .where(eq(serviceEngagements.id, engagementId))
    .limit(1);
  if (!engagement) {
    return NextResponse.json(
      { error: 'The service engagement is not active', code: ENGAGEMENT_NOT_ACTIVE_CODE },
      { status: 409 },
    );
  }
  if (engagement.clientId !== clientId) return NextResponse.json({ error: 'Service engagement not found' }, { status: 404 });
  if (engagement.serviceType !== 'credit_restoration') return wrongServiceResponse();
  return null;
}

/**
 * Inside the transaction that writes the dispute: locks the engagement row FOR SHARE and re-checks that it is the
 * client's own, active, credit restoration engagement. A client cancellation (agreement, then engagement FOR NO KEY
 * UPDATE) either committed before this lock (refused here) or waits until the dispute update commits. Lock order: take
 * no invoice or agreement lock after this one.
 */
export async function lockActiveEngagementShared(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  engagementId: string,
  clientId: string,
  options: { requireRestoration: boolean },
): Promise<NextResponse | null> {
  const [engagement] = await tx
    .select({ status: serviceEngagements.status, clientId: serviceEngagements.clientId, serviceType: serviceEngagements.serviceType })
    .from(serviceEngagements)
    .where(eq(serviceEngagements.id, engagementId))
    .limit(1)
    .for('share');
  if (!engagement || engagement.clientId !== clientId || engagement.status !== 'active') {
    return NextResponse.json(
      { error: 'The service engagement is not active', code: ENGAGEMENT_NOT_ACTIVE_CODE },
      { status: 409 },
    );
  }
  return options.requireRestoration && engagement.serviceType !== 'credit_restoration' ? wrongServiceResponse() : null;
}

export async function lockRestorationEngagementShared(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  engagementId: string,
  clientId: string,
): Promise<NextResponse | null> {
  return lockActiveEngagementShared(tx, engagementId, clientId, { requireRestoration: true });
}

/**
 * External execution (dispute submission, Services Rendered) is only allowed for an `active` engagement that belongs to
 * the same client: a closed or superseded one (for example cancelled inside the CROA Cancellation Window) never executes
 * work or bills, and another client's engagement is never accepted. With `requireEngagement`, a missing engagement id is
 * refused too (a dispute cannot be recorded as submitted without an engagement that gates it).
 * Returns the 409 response to send, or null when the engagement is active and the client's own.
 */
export async function engagementNotActiveResponse(
  engagementId: string | null | undefined,
  options: { clientId: string; requireEngagement?: boolean; requireRestoration?: boolean },
): Promise<NextResponse | null> {
  if (!engagementId) {
    if (!options.requireEngagement) return null;
    return NextResponse.json(
      { error: 'A service engagement is required to record a submission', code: ENGAGEMENT_REQUIRED_CODE },
      { status: 409 },
    );
  }
  const [engagement] = await db
    .select({ status: serviceEngagements.status, clientId: serviceEngagements.clientId, serviceType: serviceEngagements.serviceType })
    .from(serviceEngagements)
    .where(eq(serviceEngagements.id, engagementId))
    .limit(1);
  if (engagement && engagement.status === 'active' && engagement.clientId === options.clientId) {
    if (options.requireRestoration && engagement.serviceType !== 'credit_restoration') return wrongServiceResponse();
    return null;
  }
  return NextResponse.json(
    { error: 'The service engagement is not active', code: ENGAGEMENT_NOT_ACTIVE_CODE },
    { status: 409 },
  );
}

/**
 * Resolves the engagement that gates recording a dispute as submitted. A dispute that already names one is checked as
 * before (the client's own, active). A dispute created without one (generated drafts, quick re-disputes, escalations)
 * falls back to the client's SOLE active engagement: with exactly one it is used (the caller persists it on the
 * dispute), with none the submission is refused as ENGAGEMENT_NOT_ACTIVE, and with several none is guessed
 * (ENGAGEMENT_REQUIRED). One helper serves both the PUT and POST dispute routes.
 */
export async function resolveSubmissionEngagement(
  engagementId: string | null | undefined,
  clientId: string,
): Promise<{ engagementId: string; response: null } | { engagementId: null; response: NextResponse }> {
  if (engagementId) {
    const inactive = await engagementNotActiveResponse(engagementId, { clientId, requireEngagement: true, requireRestoration: true });
    return inactive ? { engagementId: null, response: inactive } : { engagementId, response: null };
  }
  // Only credit restoration engagements: a surviving credit audit must not stand in for a cancelled restoration.
  const active = await activeRestorationEngagementIds(db, clientId);
  if (active.length === 1) {
    // Same client-ownership and active checks as an explicit engagement.
    const inactive = await engagementNotActiveResponse(active[0], { clientId, requireEngagement: true, requireRestoration: true });
    return inactive ? { engagementId: null, response: inactive } : { engagementId: active[0], response: null };
  }
  if (active.length === 0) {
    return {
      engagementId: null,
      response: NextResponse.json(
        { error: 'The service engagement is not active', code: ENGAGEMENT_NOT_ACTIVE_CODE },
        { status: 409 },
      ),
    };
  }
  return {
    engagementId: null,
    response: NextResponse.json(
      { error: 'A service engagement is required to record a submission', code: ENGAGEMENT_REQUIRED_CODE },
      { status: 409 },
    ),
  };
}
