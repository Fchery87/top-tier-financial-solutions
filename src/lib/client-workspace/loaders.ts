import { cache } from 'react';
import { headers } from 'next/headers';
import { and, asc, count, desc, eq, inArray, isNotNull } from 'drizzle-orm';
import { db } from '@/db/client';
import { retryWork } from '@/lib/credit-report-claim';
import { otherHeldReports, reviewCounts } from '@/lib/report-hold';
import { analysisRecency } from '@/lib/credit-analysis-recency';
import {
  clients, creditReports, creditAnalyses, creditAccounts, disputes, creditScoreHistory, user,
  personalInfoDisputes, inquiryDisputes, clientAgreements, tasks, serviceEngagements, deletionCharges,
  invoices, invoicePayments, clientNotes, servicesRenderedEvents, disputeOutcomes,
} from '@/db/schema';
import { requireCapability } from '@/lib/admin-session';
import type { Capability } from '@/lib/capabilities';
import { decryptClientName } from '@/lib/client-display-identity';
import {
  DECRYPTION_FAILED,
  decryptClientData,
  decryptCreditAccountData,
  decryptPersonalInfoDisputeData,
  readableAccountRemarks,
  readableCreditorName,
  readableDecryptedValue,
  readableOptionalTextOrNotice,
  UNREADABLE_ACCOUNT_NUMBER_TEXT,
  UNREADABLE_REASON_TEXT,
  readableTextOrFallback,
  readOptionalText,
  UNREADABLE_NOTE_TEXT,
} from '@/lib/db-encryption';
import { loadEffectiveNegativeItems, withLiveCorrections } from '@/lib/report-view/effective-items';
import { wasMfaEnrollmentDenied } from '@/lib/capability-denial';
import { recordSensitiveRead } from '@/lib/sensitive-read-audit';
import { summarizeInvoice, type InvoiceStatus } from '@/lib/invoice-ledger';
import { deriveNextAction } from '@/lib/client-workspace/next-action';
import { hasCreditReportSince, listClientRequests, loadRequestFacts, WAITING_STATUSES } from '@/lib/client-requests/store';
import { buildComplianceGateStatus } from '@/lib/compliance-gate';
import { syncComplianceGate } from '@/lib/compliance-gate-sync';
import {
  agreementDocumentStatus, disputesForEngagement, latestRoundFacts, requiredDocumentStatus, selectPrimaryEngagement, stageSteps,
  STALE_ROUND_NOTE, staleRoundNeedsManualReimport,
} from '@/lib/client-workspace/stage-steps';
import type { ChecklistCardsProps } from '@/lib/client-workspace/checklist-types';
import { isSentDispute } from '@/lib/client-requests/sent-disputes';
import { isBureauDispute, isCompanyDispute } from '@/lib/dispute-policy-decision';
import { scoreMarkers, type ScoreMarker } from '@/lib/manual-scores';
import { listClientDocuments } from '@/lib/client-documents/store';
import { loadNextRound } from '@/lib/next-round-store';
import type { NextRoundSummary } from '@/lib/next-round';
import { loadCommunicationsFeed } from '@/lib/communications-feed-loader';
import { FEED_DEFAULT_LIMIT, FEED_MAX_LIMIT, type FeedPage } from '@/lib/communications-feed';
import type { EngagementLifecycleStage } from '@/lib/client-workspace/stages';

export class WorkspaceAccessError extends Error {
  /** True when access was refused because the team member has not enrolled in MFA. */
  readonly mfaEnrollmentRequired: boolean;

  constructor(options: { mfaEnrollmentRequired?: boolean } = {}) {
    super('Workspace access denied');
    this.mfaEnrollmentRequired = options.mfaEnrollmentRequired ?? false;
    this.name = 'WorkspaceAccessError';
  }
}

export interface LoaderContext {
  clientId: string;
  actorUserId: string;
  route: string;
  requestId: string;
}

export function toISOStringSafe(value: unknown): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  const date = new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** The client record, readiness, reports, latest analysis and score history. Records one sensitive read. */
export async function loadClientCoreFor({ clientId: id, actorUserId, route, requestId }: LoaderContext) {
  const [clientResult] = await db
    .select({
      id: clients.id,
      userId: clients.userId,
      leadId: clients.leadId,
      firstName: clients.firstName,
      lastName: clients.lastName,
      email: clients.email,
      phone: clients.phone,
      streetAddress: clients.streetAddress,
      city: clients.city,
      state: clients.state,
      zipCode: clients.zipCode,
      assignedTo: clients.assignedTo,
      archivedAt: clients.archivedAt,
      status: clients.status,
      notes: clients.notes,
      convertedAt: clients.convertedAt,
      createdAt: clients.createdAt,
      updatedAt: clients.updatedAt,
      userName: user.name,
      userEmail: user.email,
    })
    .from(clients)
    .leftJoin(user, eq(clients.userId, user.id))
    .where(eq(clients.id, id))
    .limit(1);

  if (!clientResult) return null;

  await recordSensitiveRead(db, {
    kind: 'client_record',
    actorUserId,
    clientId: clientResult.id,
    route,
    requestId,
  });

  // Decrypt client data (this read is audited above). Date of birth and SSN last 4 are NOT read here: only the
  // overview edit form needs them, through loadClientEditableIdentity (clients:write).
  const decryptedClient = decryptClientData({
    firstName: clientResult.firstName,
    lastName: clientResult.lastName,
    phone: clientResult.phone,
    streetAddress: clientResult.streetAddress,
    city: clientResult.city,
    state: clientResult.state,
    zipCode: clientResult.zipCode,
  });
  const readableNotes = readOptionalText(clientResult.notes);
  const decryptedText = (value: unknown) => (typeof value === 'string' && value !== '' ? value : null);

  // Get credit reports
  const reports = await db
    .select()
    .from(creditReports)
    .where(eq(creditReports.clientId, id))
    .orderBy(desc(creditReports.uploadedAt));

  // Get latest analysis
  const [latestAnalysis] = await db
    .select()
    .from(creditAnalyses)
    .where(eq(creditAnalyses.clientId, id))
    .orderBy(desc(analysisRecency))
    .limit(1);


  // Get score history for timeline
  const scoreHistoryResult = await db
    .select()
    .from(creditScoreHistory)
    .where(eq(creditScoreHistory.clientId, id))
    .orderBy(asc(creditScoreHistory.recordedAt));

  // Readiness only needs to know whether any dispute exists; the full list is in the credit data loader.
  const [anyDispute] = await db
    .select({ id: disputes.id })
    .from(disputes)
    .where(eq(disputes.clientId, id))
    .limit(1);

  // Readiness signals derived from existing data
  const agreementsForClient = await db
    .select({ status: clientAgreements.status })
    .from(clientAgreements)
    .where(eq(clientAgreements.clientId, id));

  const tasksForClient = await db
    .select({
      status: tasks.status,
      visibleToClient: tasks.visibleToClient,
      isBlocking: tasks.isBlocking,
      createdAt: tasks.createdAt,
      dueDate: tasks.dueDate,
    })
    .from(tasks)
    .where(eq(tasks.clientId, id));

  // The client's lifecycle lives on service_engagements (ADR 0010); the legacy client_cases table is retired.
  const engagementsForClient = await db
    .select({ id: serviceEngagements.id })
    .from(serviceEngagements)
    .where(and(eq(serviceEngagements.clientId, id), eq(serviceEngagements.status, 'active')))
    .limit(1);

  // Parse recommendations from latest analysis
  let recommendations: string[] = [];
  if (latestAnalysis?.recommendations) {
    try {
      recommendations = JSON.parse(latestAnalysis.recommendations);
    } catch {
      recommendations = [];
    }
  }

  const hasPortalUser = !!clientResult.userId;
  const hasSignedAgreement = agreementsForClient.some(a => a.status === 'signed');
  const hasCreditReport = reports.length > 0;
  const hasAnalyzedReport = !!latestAnalysis;
  const hasEngagement = engagementsForClient.length > 0;
  const hasDisputes = !!anyDispute;

  const unfinishedClientTasks = tasksForClient.filter(
    (t) => t.visibleToClient && t.status !== 'done',
  );
  const blockingTasks = unfinishedClientTasks.filter((t) => t.isBlocking);

  // Derive how long we've been waiting on the client based on the oldest blocking task
  let waitingOnClientSince: Date | null = null;
  for (const task of blockingTasks) {
    const candidate = task.dueDate || task.createdAt;
    if (!candidate) continue;
    if (!waitingOnClientSince || candidate < waitingOnClientSince) {
      waitingOnClientSince = candidate;
    }
  }

  const now = new Date();
  const waitingOnClientDays = waitingOnClientSince
    ? Math.floor((now.getTime() - waitingOnClientSince.getTime()) / (1000 * 60 * 60 * 24))
    : 0;

  // Simple SLA-style at-risk flag: client has open blocking tasks for 7+ days
  const atRisk = blockingTasks.length > 0 && waitingOnClientDays >= 7;

  const readiness = {
    has_portal_user: hasPortalUser,
    has_signed_agreement: hasSignedAgreement,
    has_credit_report: hasCreditReport,
    has_analyzed_report: hasAnalyzedReport,
    has_engagement: hasEngagement,
    has_disputes: hasDisputes,
    unfinished_client_tasks: unfinishedClientTasks.length,
    blocking_tasks: blockingTasks.length,
    waiting_on_client_since: toISOStringSafe(waitingOnClientSince),
    waiting_on_client_days: waitingOnClientSince ? waitingOnClientDays : null,
    at_risk: atRisk,
    is_ready_for_round:
      hasPortalUser && hasSignedAgreement && hasAnalyzedReport && blockingTasks.length === 0,
  };

  return {
    client: {
      id: clientResult.id,
      user_id: clientResult.userId,
      lead_id: clientResult.leadId,
      first_name: decryptedClient.firstName,
      last_name: decryptedClient.lastName,
      email: clientResult.email,
      phone: decryptedClient.phone,
      street_address: decryptedText(decryptedClient.streetAddress),
      city: decryptedText(decryptedClient.city),
      state: decryptedText(decryptedClient.state),
      zip_code: decryptedText(decryptedClient.zipCode),
      assigned_to: clientResult.assignedTo,
      archived_at: toISOStringSafe(clientResult.archivedAt),
      status: clientResult.status,
      notes: readableNotes.value,
      ...(readableNotes.unreadable ? { notes_unreadable: true } : {}),
      converted_at: toISOStringSafe(clientResult.convertedAt),
      created_at: toISOStringSafe(clientResult.createdAt),
      updated_at: toISOStringSafe(clientResult.updatedAt),
      user_name: clientResult.userName,
      user_email: clientResult.userEmail,
    },
    readiness,
    credit_reports: reports.map(r => ({
      id: r.id,
      file_name: r.fileName,
      file_type: r.fileType,
      file_url: r.fileUrl,
      file_size: r.fileSize,
      bureau: r.bureau,
      report_date: toISOStringSafe(r.reportDate),
      parse_status: r.parseStatus,
      parser_review_status: r.parserReviewStatus,
      retry_work: retryWork(r, new Date()),
      review_counts: reviewCounts(r),
      billing_waits_on: retryWork(r, new Date()) === 'billing'
        ? otherHeldReports(r.id, reports).map(held => ({ file_name: held.fileName, rejected: held.parserReviewStatus === 'rejected' }))
        : [],
      is_annual_disclosure: r.isAnnualDisclosure,
      uploaded_at: toISOStringSafe(r.uploadedAt),
    })),
    latest_analysis: latestAnalysis ? {
      id: latestAnalysis.id,
      score_transunion: latestAnalysis.scoreTransunion,
      score_experian: latestAnalysis.scoreExperian,
      score_equifax: latestAnalysis.scoreEquifax,
      total_accounts: latestAnalysis.totalAccounts,
      open_accounts: latestAnalysis.openAccounts,
      closed_accounts: latestAnalysis.closedAccounts,
      total_debt: latestAnalysis.totalDebt,
      total_credit_limit: latestAnalysis.totalCreditLimit,
      utilization_percent: latestAnalysis.utilizationPercent,
      derogatory_count: latestAnalysis.derogatoryCount,
      collections_count: latestAnalysis.collectionsCount,
      late_payment_count: latestAnalysis.latePaymentCount,
      inquiry_count: latestAnalysis.inquiryCount,
      created_at: toISOStringSafe(latestAnalysis.createdAt),
      recommendations,
    } : null,
    score_history: scoreHistoryResult.map(s => ({
      id: s.id,
      score_transunion: s.scoreTransunion,
      score_experian: s.scoreExperian,
      score_equifax: s.scoreEquifax,
      average_score: s.averageScore,
      source: s.source,
      notes: s.notes,
      recorded_at: toISOStringSafe(s.recordedAt),
    })),
  };
}

/** Accounts, negative items, disputes and the parser-derived dispute lists. Returns no contact data, so no sensitive read. */
export async function loadClientCreditDataFor(clientId: string) {
  const id = clientId;
  // Get all credit accounts, with staff corrections applied (effective values)
  const accountsResult = await withLiveCorrections('credit_account', (await db
    .select()
    .from(creditAccounts)
    .where(eq(creditAccounts.clientId, id))
    .orderBy(desc(creditAccounts.createdAt)))
    .map(account => {
      const decrypted = decryptCreditAccountData(account as unknown as Record<string, unknown>);
      return {
        ...account,
        creditorName: String(decrypted.creditorName ?? ''),
        originalCreditor: readableCreditorName(account.originalCreditor),
        accountNumber: typeof decrypted.accountNumber === 'string' ? decrypted.accountNumber : account.accountNumber,
        remarks: readableAccountRemarks(account.remarks),
      };
    }));

  // Get negative items (full list, not-disputing included so the wizard can show them), effective values
  const negativeItemsResult = await loadEffectiveNegativeItems({ clientId: id }, { includeNotDisputing: true });

  // Get disputes
  const disputesResult = await db
    .select()
    .from(disputes)
    .where(eq(disputes.clientId, id))
    .orderBy(desc(disputes.createdAt));

  // Get personal info and inquiry disputes (PII + inquiries from parser)
  const personalInfoDisputesResult = await db
    .select()
    .from(personalInfoDisputes)
    .where(eq(personalInfoDisputes.clientId, id))
    .orderBy(desc(personalInfoDisputes.createdAt));

  const inquiryDisputesResult = await db
    .select()
    .from(inquiryDisputes)
    .where(eq(inquiryDisputes.clientId, id))
    .orderBy(desc(inquiryDisputes.createdAt));
  return {
    credit_accounts: accountsResult.map(a => {
      // Each stored account row is one bureau's view (ADR 0005); the per-bureau fields keep the response shape.
      const onBureau = (bureau: string) => a.bureau === bureau;
      const bureaus = ['transunion', 'experian', 'equifax'].filter(onBureau);

      let paymentHistoryGrid: Record<string, Record<string, string>> | null = null;
      if (a.paymentHistoryGrid) {
        try {
          paymentHistoryGrid = JSON.parse(a.paymentHistoryGrid) as Record<string, Record<string, string>>;
        } catch {
          paymentHistoryGrid = null;
        }
      }

      return {
        id: a.id,
        creditor_name: a.creditorName,
        account_number: a.accountNumber === DECRYPTION_FAILED ? UNREADABLE_ACCOUNT_NUMBER_TEXT : a.accountNumber,
        account_type: a.accountType,
        account_status: a.accountStatus,
        balance: a.balance,
        credit_limit: a.creditLimit,
        high_credit: a.highCredit,
        monthly_payment: a.monthlyPayment,
        past_due_amount: a.pastDueAmount,
        payment_status: a.paymentStatus,
        payment_history_grid: paymentHistoryGrid,
        date_opened: toISOStringSafe(a.dateOpened),
        bureau: a.bureau,
        bureaus,
        on_transunion: onBureau('transunion'),
        on_experian: onBureau('experian'),
        on_equifax: onBureau('equifax'),
        transunion_date: onBureau('transunion') ? toISOStringSafe(a.dateReported) : null,
        experian_date: onBureau('experian') ? toISOStringSafe(a.dateReported) : null,
        equifax_date: onBureau('equifax') ? toISOStringSafe(a.dateReported) : null,
        transunion_balance: onBureau('transunion') ? a.balance : null,
        experian_balance: onBureau('experian') ? a.balance : null,
        equifax_balance: onBureau('equifax') ? a.balance : null,
        is_negative: a.isNegative,
        risk_level: a.riskLevel,
        corrected_fields: a.correctedFields,
      };
    }),
    negative_items: negativeItemsResult.map(n => {
      // Compute bureaus array from per-bureau booleans
      const bureaus: string[] = [];
      if (n.onTransunion) bureaus.push('transunion');
      if (n.onExperian) bureaus.push('experian');
      if (n.onEquifax) bureaus.push('equifax');

      let linkedPaymentHistoryGrid: Record<string, Record<string, string>> | null = null;
      let linkedAccountType: string | null = null;
      if (n.creditAccountId) {
        const linkedAccount = accountsResult.find(account => account.id === n.creditAccountId);
        linkedAccountType = linkedAccount?.accountType ?? null;
        if (linkedAccount?.paymentHistoryGrid) {
          try {
            linkedPaymentHistoryGrid = JSON.parse(linkedAccount.paymentHistoryGrid) as Record<string, Record<string, string>>;
          } catch {
            linkedPaymentHistoryGrid = null;
          }
        }
      }

      return {
        id: n.id,
        item_type: n.itemType,
        creditor_name: n.creditorName,
        original_creditor: readableDecryptedValue(n.originalCreditor),
        account_number: null,
        amount: n.amount,
        date_reported: toISOStringSafe(n.dateReported),
        date_of_first_delinquency: toISOStringSafe(n.dateOfFirstDelinquency),
        bureau: n.bureau, // Legacy field
        // Per-bureau presence data
        bureaus, // Computed array of bureau names
        on_transunion: n.onTransunion ?? false,
        on_experian: n.onExperian ?? false,
        on_equifax: n.onEquifax ?? false,
        transunion_date: toISOStringSafe(n.transunionDate),
        experian_date: toISOStringSafe(n.experianDate),
        equifax_date: toISOStringSafe(n.equifaxDate),
        transunion_status: n.transunionStatus,
        experian_status: n.experianStatus,
        equifax_status: n.equifaxStatus,
        account_type: linkedAccountType,
        payment_history_grid: linkedPaymentHistoryGrid,
        risk_severity: n.riskSeverity,
        recommended_action: n.recommendedAction,
        dispute_reason: n.disputeReason,
        notes: n.notes,
        disposition: n.disposition,
        source: n.source,
        corrected_fields: n.correctedFields,
      };
    }),
    negative_items_count: negativeItemsResult.length,
    personal_info_disputes: personalInfoDisputesResult.map(p => decryptPersonalInfoDisputeData(p)).map(p => ({
      id: p.id,
      bureau: p.bureau,
      type: p.type,
      value: p.value,
      created_at: toISOStringSafe(p.createdAt),
    })),
    inquiry_disputes: inquiryDisputesResult.map(i => ({
      id: i.id,
      creditor_name: readableCreditorName(i.creditorName) ?? '',
      bureau: i.bureau,
      inquiry_date: toISOStringSafe(i.inquiryDate),
      inquiry_type: i.inquiryType,
      is_past_fcra_limit: i.isPastFcraLimit,
      days_since_inquiry: i.daysSinceInquiry,
      created_at: toISOStringSafe(i.createdAt),
    })),
    disputes: disputesResult.map(d => {
      return {
        id: d.id,
        item_kind: d.itemKind,
        item_id: d.itemId,
        bureau: d.bureau,
        dispute_reason: d.disputeReason,
        dispute_type: d.disputeType,
        status: d.status,
        round: d.round,
        tracking_number: d.trackingNumber,
        sent_at: toISOStringSafe(d.sentAt),
        response_deadline: toISOStringSafe(d.responseDeadline),
        response_received_at: toISOStringSafe(d.responseReceivedAt),
        outcome: d.outcome,
        response_notes: readableOptionalTextOrNotice(d.responseNotes),
        response_document_url: d.responseDocumentUrl,
        verification_method: d.verificationMethod,
        escalation_reason: readableOptionalTextOrNotice(d.escalationReason, UNREADABLE_REASON_TEXT),
        creditor_name: readableCreditorName(d.creditorName),
        account_number: readableOptionalTextOrNotice(d.accountNumber, UNREADABLE_ACCOUNT_NUMBER_TEXT),
        target_recipient: d.escalationPath ?? null,
        company_letter: isCompanyDispute(d),
        created_at: toISOStringSafe(d.createdAt),
      };
    }),
  };
}

async function actorContext(route: string) {
  const user = await requireCapability('clients:read');
  if (!user) throw new WorkspaceAccessError({ mfaEnrollmentRequired: await wasMfaEnrollmentDenied() });
  const requestId = (await headers()).get('x-request-id') ?? 'unavailable';
  return { actorUserId: user.id, requestId, route };
}

export type ClientCore = NonNullable<Awaited<ReturnType<typeof loadClientCoreFor>>>;
export type ClientCreditData = Awaited<ReturnType<typeof loadClientCreditDataFor>>;

export const loadClientCore = cache(async (clientId: string): Promise<ClientCore | null> => {
  const context = await actorContext(`/workspace/clients/${clientId}`);
  return loadClientCoreFor({ clientId, ...context });
});

export type EditableClientIdentity = { date_of_birth: string | null; ssn_last_4: string | null };

/**
 * Date of birth and SSN last 4 for the overview edit form only. Needs clients:write (a viewer without it gets null,
 * and the form hides both fields), decrypts nothing else, and records its own sensitive read.
 */
export async function loadClientEditableIdentityFor({ clientId, actorUserId, route, requestId }: LoaderContext): Promise<EditableClientIdentity | null> {
  const [row] = await db
    .select({ id: clients.id, dateOfBirth: clients.dateOfBirth, ssnLast4: clients.ssnLast4 })
    .from(clients)
    .where(eq(clients.id, clientId))
    .limit(1);
  if (!row) return null;
  await recordSensitiveRead(db, { kind: 'client_record', actorUserId, clientId: row.id, route, requestId });
  const decrypted = decryptClientData({ dateOfBirth: row.dateOfBirth, ssnLast4: row.ssnLast4 });
  const text = (value: unknown) => (typeof value === 'string' && value !== '' ? value : null);
  return { date_of_birth: text(decrypted.dateOfBirth), ssn_last_4: text(decrypted.ssnLast4) };
}

export const loadClientEditableIdentity = cache(async (clientId: string): Promise<EditableClientIdentity | null> => {
  const writer = await requireCapability('clients:write');
  if (!writer) return null;
  const requestId = (await headers()).get('x-request-id') ?? 'unavailable';
  return loadClientEditableIdentityFor({ clientId, actorUserId: writer.id, route: `/workspace/clients/${clientId}/overview`, requestId });
});

export const loadClientCreditData = cache(async (clientId: string): Promise<ClientCreditData> => {
  await actorContext(`/workspace/clients/${clientId}`);
  return loadClientCreditDataFor(clientId);
});

type BureauScores = { transunion: number | null; experian: number | null; equifax: number | null };

export interface ClientSummary {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  assignedTo: { id: string; name: string } | null;
  engagement: { id: string; serviceType: 'credit_audit' | 'credit_restoration'; stage: EngagementLifecycleStage; round: number | null } | null;
  /** Every active engagement, so staff can see which service types are open before opening another. */
  activeEngagements: Array<{ id: string; serviceType: 'credit_audit' | 'credit_restoration'; stage: EngagementLifecycleStage }>;
  /** Whether the viewer may change lifecycle stages and open engagements (agreements:write). */
  canManageEngagements: boolean;
  archivedAt: string | null;
  scores: BureauScores & { changeSinceFirst: BureauScores };
  balanceDueCents: number;
  nextAction: { label: string; href: string } | null;
  openRequestCount: number;
}

type ScoreRow = { scoreTransunion: number | null; scoreExperian: number | null; scoreEquifax: number | null };

function scoresFromHistory(history: ScoreRow[], fallback: BureauScores): BureauScores & { changeSinceFirst: BureauScores } {
  const first = history[0];
  const last = history[history.length - 1];
  const delta = (now: number | null | undefined, then: number | null | undefined) =>
    typeof now === 'number' && typeof then === 'number' ? now - then : null;
  return {
    transunion: last?.scoreTransunion ?? fallback.transunion,
    experian: last?.scoreExperian ?? fallback.experian,
    equifax: last?.scoreEquifax ?? fallback.equifax,
    changeSinceFirst: history.length > 1 && first && last
      ? {
          transunion: delta(last.scoreTransunion, first.scoreTransunion),
          experian: delta(last.scoreExperian, first.scoreExperian),
          equifax: delta(last.scoreEquifax, first.scoreEquifax),
        }
      : { transunion: null, experian: null, equifax: null },
  };
}

export const loadClientSummary = cache(async (clientId: string): Promise<ClientSummary | null> => {
  const core = await loadClientCore(clientId);
  if (!core) return null;

  const [clientRow] = await db
    .select({ assignedTo: clients.assignedTo })
    .from(clients)
    .where(eq(clients.id, clientId))
    .limit(1);

  const [assignee] = clientRow?.assignedTo
    ? await db.select({ id: user.id, name: user.name }).from(user).where(eq(user.id, clientRow.assignedTo)).limit(1)
    : [];

  // service_engagements.lifecycle_stage is the canonical stage; the primary engagement is chosen as everywhere else.
  const activeEngagements = await db
    .select({ id: serviceEngagements.id, serviceType: serviceEngagements.serviceType, lifecycleStage: serviceEngagements.lifecycleStage, openedAt: serviceEngagements.openedAt })
    .from(serviceEngagements)
    .where(and(eq(serviceEngagements.clientId, clientId), eq(serviceEngagements.status, 'active')))
    .orderBy(desc(serviceEngagements.openedAt));
  const engagement = selectPrimaryEngagement(activeEngagements);
  const canManageEngagements = Boolean(await requireCapability('agreements:write'));

  const sentDisputes = await db
    .select({
      round: disputes.round,
      escalationPath: disputes.escalationPath,
      disputeType: disputes.disputeType,
      methodology: disputes.methodology,
      policyDecision: disputes.policyDecision,
    })
    .from(disputes)
    .where(and(eq(disputes.clientId, clientId), isNotNull(disputes.sentAt)));
  // The bureau round: a company letter or CFPB complaint is not one.
  const round = sentDisputes.filter(d => isBureauDispute(d)).reduce<number | null>((max, d) => (d.round != null && (max === null || d.round > max) ? d.round : max), null);

  const pendingInvoices = await db
    .select({ id: invoices.id, amount: invoices.amount, status: invoices.status })
    .from(invoices)
    .where(and(eq(invoices.clientId, clientId), eq(invoices.status, 'pending')));
  const payments = pendingInvoices.length
    ? await db
        .select({ invoiceId: invoicePayments.invoiceId, kind: invoicePayments.kind, amountCents: invoicePayments.amountCents, receivedAt: invoicePayments.receivedAt })
        .from(invoicePayments)
        .where(inArray(invoicePayments.invoiceId, pendingInvoices.map((invoice) => invoice.id)))
    : [];
  const balanceDueCents = pendingInvoices.reduce((sum, invoice) => sum + summarizeInvoice(
    { amountCents: invoice.amount, status: (invoice.status ?? 'pending') as InvoiceStatus },
    payments.filter((entry) => entry.invoiceId === invoice.id),
  ).balanceCents, 0);

  const reviewCharges = await db
    .select({ id: deletionCharges.id })
    .from(deletionCharges)
    .where(and(eq(deletionCharges.clientId, clientId), eq(deletionCharges.status, 'needs_review')));
  const draftRoundInvoices = await db
    .select({ id: invoices.id })
    .from(invoices)
    .where(and(eq(invoices.clientId, clientId), eq(invoices.status, 'draft'), isNotNull(invoices.disputeRound)));

  const history = await db
    .select({ scoreTransunion: creditScoreHistory.scoreTransunion, scoreExperian: creditScoreHistory.scoreExperian, scoreEquifax: creditScoreHistory.scoreEquifax })
    .from(creditScoreHistory)
    .where(eq(creditScoreHistory.clientId, clientId))
    .orderBy(asc(creditScoreHistory.recordedAt));

  const analysis = core.latest_analysis;
  // Waiting (open or escalated) requests, and rejected documents no newer upload of the same type has replaced.
  const { openRequests, openDocumentRequests, openReimportRequests, rejectedDocuments } = await loadRequestFacts(clientId);

  // core.client is already decrypted; it is never sent to the browser as ciphertext.
  const name = [core.client.first_name, core.client.last_name].map((part) => String(part ?? '').trim()).filter(Boolean).join(' ');
  const nextAction = deriveNextAction({
    clientId,
    agreementUnsigned: !core.readiness.has_signed_agreement,
    openDocumentRequests,
    rejectedDocuments,
    // The reminder run opens an upload_credit_report request when a sent round is due, so a waiting one means due.
    reimportDue: openReimportRequests > 0,
    deletionChargesNeedingReview: reviewCharges.length,
    draftRoundInvoices: draftRoundInvoices.length,
  });

  return {
    id: core.client.id,
    name,
    email: core.client.email,
    phone: typeof core.client.phone === 'string' ? core.client.phone : null,
    assignedTo: assignee ? { id: assignee.id, name: assignee.name } : null,
    engagement: engagement
      ? { id: engagement.id, serviceType: engagement.serviceType, stage: engagement.lifecycleStage, round }
      : null,
    activeEngagements: activeEngagements.map((entry) => ({ id: entry.id, serviceType: entry.serviceType, stage: entry.lifecycleStage })),
    canManageEngagements,
    archivedAt: core.client.archived_at ?? null,
    scores: scoresFromHistory(history, {
      transunion: analysis?.score_transunion ?? null,
      experian: analysis?.score_experian ?? null,
      equifax: analysis?.score_equifax ?? null,
    }),
    balanceDueCents,
    nextAction,
    openRequestCount: openRequests,
  };
});

/** Columns the tasks list needs; shared with GET /api/workspace/tasks so both return the same shape. */
export const taskListSelection = {
  id: tasks.id,
  clientId: tasks.clientId,
  assigneeId: tasks.assigneeId,
  createdById: tasks.createdById,
  title: tasks.title,
  description: tasks.description,
  status: tasks.status,
  priority: tasks.priority,
  dueDate: tasks.dueDate,
  completedAt: tasks.completedAt,
  createdAt: tasks.createdAt,
  updatedAt: tasks.updatedAt,
  visibleToClient: tasks.visibleToClient,
  isBlocking: tasks.isBlocking,
  clientFirstName: clients.firstName,
  clientLastName: clients.lastName,
  assigneeName: user.name,
};

type TaskListRow = {
  id: string; clientId: string | null; assigneeId: string | null; createdById: string | null; title: string;
  description: string | null; status: 'todo' | 'in_progress' | 'review' | 'done' | null; priority: 'low' | 'medium' | 'high' | 'urgent' | null;
  dueDate: Date | null; completedAt: Date | null; createdAt: Date | null; updatedAt: Date | null;
  visibleToClient: boolean | null; isBlocking: boolean | null;
  clientFirstName: string | null; clientLastName: string | null; assigneeName: string | null;
};

export function toTaskListItem(t: TaskListRow) {
  return {
    id: t.id,
    client_id: t.clientId,
    assignee_id: t.assigneeId,
    created_by_id: t.createdById,
    title: t.title,
    description: t.description,
    status: t.status,
    priority: t.priority,
    due_date: t.dueDate?.toISOString() || null,
    completed_at: t.completedAt?.toISOString() || null,
    created_at: t.createdAt?.toISOString(),
    updated_at: t.updatedAt?.toISOString(),
    visible_to_client: t.visibleToClient,
    is_blocking: t.isBlocking,
    client_name: t.clientFirstName && t.clientLastName
      ? decryptClientName(t.clientFirstName, t.clientLastName).fullName
      : null,
    assignee_name: t.assigneeName,
  };
}

/** One client's notes, newest first, with the total. Shared with GET /api/workspace/notes. */
export async function loadClientNotesFor(clientId: string, options: { limit?: number; offset?: number } = {}) {
  const { limit = 50, offset = 0 } = options;
  const whereClause = eq(clientNotes.clientId, clientId);
  const [items, totalResult] = await Promise.all([
    db
      .select({
        id: clientNotes.id,
        clientId: clientNotes.clientId,
        authorId: clientNotes.authorId,
        content: clientNotes.content,
        createdAt: clientNotes.createdAt,
        updatedAt: clientNotes.updatedAt,
        clientFirstName: clients.firstName,
        clientLastName: clients.lastName,
        authorName: user.name,
      })
      .from(clientNotes)
      .leftJoin(clients, eq(clientNotes.clientId, clients.id))
      .leftJoin(user, eq(clientNotes.authorId, user.id))
      .where(whereClause)
      .orderBy(desc(clientNotes.createdAt))
      .limit(limit)
      .offset(offset),
    db.select({ count: count() }).from(clientNotes).where(whereClause),
  ]);
  return {
    items: items.map((n) => ({
      id: n.id,
      client_id: n.clientId,
      author_id: n.authorId,
      content: readableTextOrFallback(n.content, UNREADABLE_NOTE_TEXT),
      created_at: n.createdAt?.toISOString(),
      updated_at: n.updatedAt?.toISOString(),
      client_name: n.clientFirstName && n.clientLastName
        ? decryptClientName(n.clientFirstName, n.clientLastName).fullName
        : null,
      author_name: n.authorName,
    })),
    total: totalResult[0].count,
  };
}

/** One client's tasks, newest first. */
export async function loadClientTasksFor(clientId: string, options: { limit?: number; offset?: number } = {}) {
  const { limit = 50, offset = 0 } = options;
  const items = await db
    .select(taskListSelection)
    .from(tasks)
    .leftJoin(clients, eq(tasks.clientId, clients.id))
    .leftJoin(user, eq(tasks.assigneeId, user.id))
    .where(eq(tasks.clientId, clientId))
    .orderBy(desc(tasks.createdAt))
    .limit(limit)
    .offset(offset);
  return items.map(toTaskListItem);
}

export const loadClientTasks = cache(async (clientId: string) => {
  const staff = await requireCapability('tasks:read');
  if (!staff) throw new WorkspaceAccessError({ mfaEnrollmentRequired: await wasMfaEnrollmentDenied() });
  return loadClientTasksFor(clientId);
});

export const loadClientNotes = cache(async (clientId: string) => {
  await actorContext(`/workspace/clients/${clientId}`);
  return (await loadClientNotesFor(clientId)).items;
});

/**
 * Authorizes a tab page that loads its own data (Billing) and checks the client exists, without the core loader's
 * queries. It returns no contact data, so it records no sensitive read: the billing page never shows the client's
 * name or contact fields (the layout's summary load already audits those on a hard load).
 */
export const loadClientAccess = cache(async (clientId: string, capability: Capability = 'clients:read'): Promise<boolean> => {
  await actorContext(`/workspace/clients/${clientId}`);
  if (capability !== 'clients:read') {
    const staff = await requireCapability(capability);
    if (!staff) throw new WorkspaceAccessError({ mfaEnrollmentRequired: await wasMfaEnrollmentDenied() });
  }
  const [row] = await db.select({ id: clients.id }).from(clients).where(eq(clients.id, clientId)).limit(1);
  return !!row;
});

/** Documents of a client for the Documents tab. Contains no contact data, so it records no sensitive read. */
export const loadClientDocuments = cache(async (clientId: string) => {
  await actorContext(`/workspace/clients/${clientId}/documents`);
  return listClientDocuments(clientId);
});

/**
 * The next-round tray for a tab: with a report id, the draft round that adds from that report go
 * into; without one, the client's primary draft. Null (no tray, the tab still renders) without
 * disputes:read, when the report is not the client's, or when there is no draft round.
 */
export const loadNextRoundSummary = cache(async (clientId: string, reportId: string | null): Promise<NextRoundSummary | null> => {
  await actorContext(`/workspace/clients/${clientId}`);
  if (!(await requireCapability('disputes:read'))) return null;
  const view = await loadNextRound(clientId, reportId ? { reportId } : {});
  if ('result' in view || !view.cycle_id || view.cycle_number === null) return null;
  return {
    cycleId: view.cycle_id,
    cycleNumber: view.cycle_number,
    counts: view.counts,
    items: view.items.map((entry) => ({
      negativeItemId: entry.negative_item_id,
      bureaus: entry.bureaus,
      reasonCode: entry.reason_code,
      reasonText: entry.reason_text,
      evidenceDocumentIds: entry.evidence_document_ids,
    })),
  };
});

/** Staff-opened document requests that are still waiting on the client (open or escalated). */
export const loadClientRequests = cache(async (clientId: string) => {
  await actorContext(`/workspace/clients/${clientId}/documents`);
  const requests = await listClientRequests(clientId);
  return requests.filter(
    (request) => request.kind === 'upload_document' && (WAITING_STATUSES as readonly string[]).includes(request.status),
  );
});

/** Whether the signed-in staff member may write client data. Never throws; it only gates which controls render. */
export const loadCanWriteClient = cache(async (): Promise<boolean> => {
  return Boolean(await requireCapability('clients:write'));
});

/** Whether the signed-in staff member may change disputes. Never throws; it only gates which controls render. */
export const loadCanWriteDisputes = cache(async (): Promise<boolean> => {
  return Boolean(await requireCapability('disputes:write'));
});

/** Team members a client can be assigned to (the contact card's Assigned staff list). Empty without clients:write. */
export const loadAssignableStaff = cache(async (): Promise<Array<{ id: string; name: string }>> => {
  if (!(await loadCanWriteClient())) return [];
  const rows = await db
    .select({ id: user.id, name: user.name, email: user.email, banned: user.banned })
    .from(user)
    .where(inArray(user.role, ['staff', 'admin', 'super_admin']))
    .orderBy(asc(user.name));
  return rows.filter((row) => !row.banned).map((row) => ({ id: row.id, name: row.name || row.email }));
});

/**
 * Everything the Overview checklists show, built on the server: the Compliance Gate (the same records the Billing tab
 * used), the stage steps and the required documents. Only statuses, labels and gate text reach the browser, so no
 * decrypted client data, file names or storage keys are involved. The gate needs agreements:read; without it the
 * gate list is hidden rather than failing the page.
 */
export const loadOverviewChecklists = cache(async (clientId: string): Promise<ChecklistCardsProps> => {
  await actorContext(`/workspace/clients/${clientId}/overview`);
  const [canWrite, gateReader, gateWriter] = await Promise.all([
    loadCanWriteClient(),
    requireCapability('agreements:read'),
    requireCapability('agreements:write'),
  ]);

  // A client can have one active engagement per service type, and each has its own gate.
  const engagements = await db
    .select({ id: serviceEngagements.id, serviceType: serviceEngagements.serviceType, lifecycleStage: serviceEngagements.lifecycleStage, openedAt: serviceEngagements.openedAt })
    .from(serviceEngagements)
    .where(and(eq(serviceEngagements.clientId, clientId), eq(serviceEngagements.status, 'active')))
    .orderBy(desc(serviceEngagements.openedAt));
  const engagement = selectPrimaryEngagement(engagements);

  const [documents, requests, agreements] = await Promise.all([
    listClientDocuments(clientId),
    loadClientRequests(clientId),
    db.select({ status: clientAgreements.status }).from(clientAgreements).where(eq(clientAgreements.clientId, clientId)),
  ]);

  let gates: ChecklistCardsProps['gates'] = null;
  if (gateReader) {
    gates = [];
    for (const item of [...engagements].sort((x, y) => x.serviceType.localeCompare(y.serviceType) || x.id.localeCompare(y.id))) {
      const records = await syncComplianceGate(item.id);
      gates.push({ engagementId: item.id, serviceType: item.serviceType, checks: buildComplianceGateStatus(records ?? []).checks });
    }
  }

  let steps: ChecklistCardsProps['steps'] = [];
  let staleRoundNote: string | null = null;
  if (engagement) {
    const [importedReports, packageEvents, disputeRows] = await Promise.all([
      db.select({ total: count() }).from(creditReports).where(and(eq(creditReports.clientId, clientId), eq(creditReports.parseStatus, 'completed'))),
      db.select({ id: servicesRenderedEvents.id }).from(servicesRenderedEvents).where(and(
        eq(servicesRenderedEvents.serviceEngagementId, engagement.id),
        eq(servicesRenderedEvents.eventType, 'first_dispute_package_submitted'),
      )).limit(1),
      db.select({
        serviceEngagementId: disputes.serviceEngagementId, round: disputes.round, status: disputes.status,
        sentAt: disputes.sentAt, responseReceivedAt: disputes.responseReceivedAt,
        escalationPath: disputes.escalationPath, disputeType: disputes.disputeType, methodology: disputes.methodology,
        policyDecision: disputes.policyDecision,
      }).from(disputes).where(eq(disputes.clientId, clientId)),
    ]);
    const restorationCount = engagements.filter((item) => item.serviceType === 'credit_restoration').length;
    const round = latestRoundFacts(disputesForEngagement(disputeRows, engagement, restorationCount));
    const reportAfterLatestRound = round.latestRoundFirstSentAt
      ? await hasCreditReportSince({ clientId, engagementId: engagement.id, since: round.latestRoundFirstSentAt })
      : false;
    const staleInput = {
      serviceType: engagement.serviceType,
      latestRoundFirstSentAt: round.latestRoundFirstSentAt,
      reportAfterLatestRound,
      now: new Date(),
    };
    // Look up the client's requests only when the round is otherwise stale.
    if (staleRoundNeedsManualReimport({ ...staleInput, hasOpenReimportRequest: false })) {
      const hasOpenReimportRequest = (await listClientRequests(clientId)).some((request) => request.kind === 'upload_credit_report'
        && (WAITING_STATUSES as readonly string[]).includes(request.status));
      if (!hasOpenReimportRequest) staleRoundNote = STALE_ROUND_NOTE;
    }
    steps = stageSteps({
      stage: engagement.lifecycleStage,
      firstDisputePackageSubmitted: packageEvents.length > 0,
      reportsImported: Number(importedReports[0]?.total ?? 0),
      roundsSent: round.roundsSent,
      latestRoundAllResponded: round.latestRoundAllResponded,
      reportAfterLatestRound,
    });
  }

  return {
    clientId,
    gates,
    canAttest: Boolean(gateWriter),
    canWrite,
    steps,
    staleRoundNote,
    documents: [
      { key: 'government_id', label: 'Government ID', status: requiredDocumentStatus('government_id', documents, requests) },
      { key: 'proof_of_address', label: 'Proof of address', status: requiredDocumentStatus('proof_of_address', documents, requests) },
      { key: 'signed_agreement', label: 'Signed agreement', status: agreementDocumentStatus(agreements.map((agreement) => agreement.status)) },
    ],
  };
});

/** Chart markers for the Scores tab: first-sent date of each round and deletion response dates. No contact data. */
export const loadClientScoreMarkers = cache(async (clientId: string): Promise<ScoreMarker[]> => {
  await actorContext(`/workspace/clients/${clientId}/scores`);
  const sent = await db
    .select({
      round: disputes.round,
      sentAt: disputes.sentAt,
      status: disputes.status,
      escalationPath: disputes.escalationPath,
      disputeType: disputes.disputeType,
      methodology: disputes.methodology,
      policyDecision: disputes.policyDecision,
    })
    .from(disputes)
    .where(and(eq(disputes.clientId, clientId), isNotNull(disputes.sentAt)));
  const firstSent = new Map<number, Date>();
  for (const dispute of sent) {
    // "Round N sent" marks a bureau round, so a company letter or CFPB complaint adds no marker.
    if (!isBureauDispute(dispute) || !dispute.sentAt || !isSentDispute({ sentAt: dispute.sentAt, status: dispute.status })) continue;
    const round = dispute.round ?? 1;
    const current = firstSent.get(round);
    if (!current || dispute.sentAt < current) firstSent.set(round, dispute.sentAt);
  }
  const outcomes = await db
    .select({ responseDate: disputeOutcomes.responseDate, creditorName: disputeOutcomes.creditorName })
    .from(disputeOutcomes)
    .where(and(eq(disputeOutcomes.clientId, clientId), eq(disputeOutcomes.outcome, 'deleted'), isNotNull(disputeOutcomes.responseDate)));
  return scoreMarkers(
    [...firstSent.entries()].map(([round, sentAt]) => ({ round, sentAt })),
    outcomes.flatMap((o) => (o.responseDate
      ? [{ responseDate: o.responseDate, creditorName: readableCreditorName(o.creditorName) }]
      : [])),
  );
});

/** Whether the viewer may read and send portal messages. Never throws; it only gates what the Messages tab shows. */
export const loadMessagingAccess = cache(async (): Promise<{ canRead: boolean; canWrite: boolean }> => {
  const [reader, writer] = await Promise.all([requireCapability('messages:read'), requireCapability('messages:write')]);
  return { canRead: Boolean(reader), canWrite: Boolean(writer) };
});

/**
 * The newest communications for a client (clients:read). Message subjects and previews are included only when the
 * viewer also has messages:read. Entries hold short plain-text previews only: no addresses, files or storage keys.
 */
export const loadClientFeed = cache(async (clientId: string, limit: number = FEED_DEFAULT_LIMIT): Promise<FeedPage> => {
  await actorContext(`/workspace/clients/${clientId}`);
  const { canRead } = await loadMessagingAccess();
  return loadCommunicationsFeed(clientId, { limit: Math.min(limit, FEED_MAX_LIMIT), before: null, includeMessageText: canRead });
});
