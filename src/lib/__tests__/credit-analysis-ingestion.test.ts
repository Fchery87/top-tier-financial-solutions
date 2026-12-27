// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Call = { kind: 'insert' | 'update' | 'delete'; table: unknown; values?: unknown; where?: unknown };
const calls = vi.hoisted(() => ({ log: [] as Array<{ kind: string; table: unknown; values?: unknown; where?: unknown }>, order: [] as string[] }));
const logMock = vi.hoisted(() => ({ logServerEvent: vi.fn() }));
const dbMock = vi.hoisted(() => ({ select: vi.fn(), update: vi.fn(), insert: vi.fn(), delete: vi.fn(), transaction: vi.fn() }));
const annualMock = vi.hoisted(() => ({ extendDisputesForAnnualReport: vi.fn(async () => 2) }));
const hooksMock = vi.hoisted(() => ({ onCreditReportImported: vi.fn() }));
const billingMock = vi.hoisted(() => ({ runPostImportBilling: vi.fn(async () => undefined) }));
const loaderMock = vi.hoisted(() => ({ loadComparableTradelines: vi.fn(async () => []) }));
const timelineMock = vi.hoisted(() => ({ loadTimelineFindings: vi.fn(async () => []) }));
const parsed = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
const normalized = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
const storedFile = vi.hoisted(() => ({ text: '<html></html>', type: 'html' }));
const parserSpy = vi.hoisted(() => ({ parseHtmlCreditReport: vi.fn() }));

/** A drizzle builder stand-in that records what is written and resolves to `result`. */
function recording(kind: Call['kind'], table: unknown, result: unknown | ((entry: Call) => unknown)) {
  const entry: Call = { kind, table };
  calls.log.push(entry);
  const proxy: unknown = new Proxy({}, {
    get(_, key) {
      if (key === 'then') return (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) => Promise.resolve(typeof result === 'function' ? (result as (entry: Call) => unknown)(entry) : result).then(resolve, reject);
      return (...args: unknown[]) => {
        if (key === 'values' || key === 'set') entry.values = args[0];
        if (key === 'where') entry.where = args[0];
        return proxy;
      };
    },
  });
  return proxy;
}
const selectChain = (result: unknown = []) => recording('insert', 'select', result);

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/client-requests/hooks', () => hooksMock);
// The extension itself is covered in annual-disclosure-deadlines.test.ts; here, when analysis runs it.
vi.mock('@/lib/disputes/annual-disclosure', () => annualMock);
vi.mock('@/lib/r2-storage', () => ({ getFileFromR2: vi.fn(async () => Buffer.from(storedFile.text)) }));
vi.mock('@/lib/parsers/html-parser', () => ({ parseHtmlCreditReport: (...args: unknown[]) => { parserSpy.parseHtmlCreditReport(...args); return parsed.value; } }));
vi.mock('@/lib/credit-report-normalization/normalize-report', () => ({ normalizeCreditReport: vi.fn(() => normalized.value) }));
vi.mock('@/lib/credit-account-ingest', () => ({ buildCreditAccountDerivedFields: vi.fn(() => ({ completenessScore: 100, missingFields: [], remarks: null })) }));
vi.mock('@/lib/credit-account-bureau-presence', () => ({ getAccountBureaus: vi.fn((a: { bureau?: string }) => [a.bureau ?? 'transunion']) }));
vi.mock('@/lib/cross-bureau-loader', () => loaderMock);
vi.mock('@/lib/item-timeline-loader', () => timelineMock);
vi.mock('@/lib/letter-findings', () => ({ collectItemFindings: vi.fn(async () => []) }));
vi.mock('@/lib/post-import-billing', () => billingMock);
vi.mock('@/lib/server-logger', () => logMock);
// Real PDF extraction loads a native addon (@napi-rs/canvas); running it in more than one Vitest worker thread
// crashed the runner, so real extraction is covered only in pdf-routing.test.ts. Here the PDF reader is stubbed.
const pdfReader = vi.hoisted(() => ({ error: undefined as Error | undefined }));
vi.mock('@/lib/parsers/pdf-parser', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/parsers/pdf-parser')>()),
  parsePdfCreditReport: vi.fn(async () => { throw pdfReader.error ?? new Error('no stubbed PDF result'); }),
}));

import { adminActivityLog } from '@/db/schema';
import { PgDialect } from 'drizzle-orm/pg-core';
import { creditAccounts, creditAnalyses, creditReports, creditScoreHistory, inquiryDisputes, negativeItems, personalInfoDisputes, publicRecords } from '@/db/schema';
import { analyzeCreditReport } from '@/lib/credit-analysis';
import { ReportBusyError } from '@/lib/credit-report-claim';
import { parseIdentityIQReport } from '@/lib/parsers/identityiq-parser';
import { identityIqReport, tradeline } from '@/lib/parsers/__tests__/identityiq-fixture';
import { encrypt } from '@/lib/encryption';
import { PdfTooLargeError, ScannedPdfError } from '@/lib/parsers/pdf-text';
import { decryptPublicRecordData, decryptNegativeItemData } from '@/lib/db-encryption';

const CLAIMED_AT = new Date('2026-12-01T10:00:00Z');
const report = (overrides: object = {}) => ({ id: 'rep-1', clientId: 'c-1', serviceEngagementId: 'e-1', fileUrl: 'k', fileType: 'html', bureau: 'transunion', reportDate: null, parseStartedAt: CLAIMED_AT, ...overrides });
const account = { creditorName: 'Bank', accountNumber: '1234', accountStatus: 'open', paymentStatus: 'current', accountType: 'revolving' };
const negative = { itemType: 'collection', creditorName: 'Midland', accountNumber: '9', amount: 100, riskSeverity: 'high' };
const lowConfidence = { source: 'unknown', confidence: 'low', signatures: [] };
const goodSource = { source: 'identityiq', confidence: 'high', signatures: [] };

/** The writes guarded by this run's claim: the status that ends the run and the release of the lock. */
const isTerminalWrite = (values: Record<string, unknown> | undefined) =>
  !!values && (values.parseStartedAt === null || 'parserReviewStatus' in values || values.parseStatus === 'failed');

function setup(opts: { report?: object; claim?: boolean; lostLock?: boolean; alreadyClaimed?: boolean; parsedValue: Record<string, unknown>; normalizedValue?: Record<string, unknown> }) {
  dbMock.transaction.mockImplementation(async (run) => run({ ...dbMock, select: vi.fn()
    .mockReturnValueOnce(selectChain([{id:'rep-1'}])).mockReturnValueOnce(selectChain([]))
    .mockReturnValueOnce(selectChain([])).mockImplementation(dbMock.select) }));
  if (!opts.alreadyClaimed) dbMock.transaction.mockImplementationOnce(async run => run({ ...dbMock, select: vi.fn()
    .mockReturnValueOnce(selectChain([opts.report ?? report()])).mockImplementation(() => selectChain([])) }));
  parsed.value = opts.parsedValue;
  normalized.value = opts.normalizedValue ?? { accounts: [{ account }], negativeItems: [{ item: negative }], warnings: [] };
  dbMock.select.mockImplementation(() => selectChain([]));
  if (opts.alreadyClaimed) dbMock.select.mockReturnValueOnce(selectChain([opts.report ?? report()]));
  let firstUpdate = !opts.alreadyClaimed;
  dbMock.update.mockImplementation((table: unknown) => {
    if (firstUpdate && table === creditReports) { firstUpdate = false; return recording('update', table, opts.claim === false ? [] : [{ id: 'rep-1' }]); }
    firstUpdate = false;
    // Lock-guarded writes (the ones that release the lock) match no row once another run owns the lock.
    return recording('update', table, (entry: Call) => (table === creditReports && opts.lostLock && isTerminalWrite(entry.values as Record<string, unknown>) ? [] : [{ id: 'rep-1' }]));
  });
  dbMock.insert.mockImplementation((table: unknown) => recording('insert', table, []));
  dbMock.delete.mockImplementation((table: unknown) => recording('delete', table, []));
}
const parsedBase = (extra: object = {}) => ({
  accounts: [account], negativeItems: [negative], inquiries: [], scores: { transunion: 650 }, summary: {}, detectedSource: goodSource, ...extra,
});
const dialect = new PgDialect();
const whereOf = (entry: { where?: unknown } | undefined) => dialect.sqlToQuery(entry!.where as never);
const lockReleases = () => calls.log.filter((c) => c.kind === 'update' && c.table === creditReports && c.values && 'parseStartedAt' in (c.values as object) && (c.values as { parseStartedAt: unknown }).parseStartedAt === null);
const inserted = (table: unknown) => calls.log.filter((c) => c.kind === 'insert' && c.table === table);
const reportUpdates = () => calls.log.filter((c) => c.kind === 'update' && c.table === creditReports).map((c) => c.values as Record<string, unknown>);

beforeEach(() => {
  vi.clearAllMocks();
  calls.log.length = 0;
  calls.order.length = 0;
  storedFile.text = '<html></html>';
  storedFile.type = 'html';
});

describe('analyzeCreditReport: needs_review approval', () => {
  it('runs the full pipeline when staff approved a report the gate would hold', async () => {
    setup({ alreadyClaimed: true, parsedValue: parsedBase({ detectedSource: lowConfidence }) });
    await analyzeCreditReport('rep-1', { reviewDecision: 'approved', claimed: true });
    expect(inserted(negativeItems)).toHaveLength(1);
    expect(inserted(creditAnalyses)).toHaveLength(1);
    expect(inserted(creditScoreHistory)).toHaveLength(1);
    expect(loaderMock.loadComparableTradelines).toHaveBeenCalledTimes(1);
    expect(billingMock.runPostImportBilling).toHaveBeenCalledTimes(1);
    expect(reportUpdates().find((values) => values.parserReviewStatus === 'approved')).toMatchObject({ parseStatus: 'completed' });
  });

  it('still holds the same report for review when no decision was made', async () => {
    setup({ parsedValue: parsedBase({ detectedSource: lowConfidence }) });
    await analyzeCreditReport('rep-1');
    expect(inserted(negativeItems)).toHaveLength(0);
    expect(billingMock.runPostImportBilling).not.toHaveBeenCalled();
    expect(reportUpdates().at(-1)).toMatchObject({ parserReviewStatus: 'needs_review' });
  });

  it('does not claim again when the caller already did', async () => {
    setup({ alreadyClaimed: true, parsedValue: parsedBase() });
    await analyzeCreditReport('rep-1', { reviewDecision: 'approved', claimed: true });
    expect(reportUpdates()[0]).not.toMatchObject({ parseStatus: 'processing' });
  });
});

describe('analyzeCreditReport: ticket 12 provider routing', () => {
  it('holds a report from a source without a dedicated parser for staff review', async () => {
    setup({ parsedValue: parsedBase({ detectedSource: { source: 'privacyguard', confidence: 'high', signatures: [] } }) });
    await analyzeCreditReport('rep-1');
    expect(inserted(negativeItems)).toHaveLength(0);
    const held = reportUpdates().at(-1)!;
    expect(held).toMatchObject({ parserReviewStatus: 'needs_review' });
    expect(JSON.parse(held.rawData as string).parserReviewReason).toBe('No dedicated parser for this report format');
  });

  it('tells staff why a report with unreadable status rows was held', async () => {
    setup({ parsedValue: parsedBase({ detectedSource: { source: 'smartcredit', confidence: 'low', signatures: ['html:misaligned-rows'] } }) });
    await analyzeCreditReport('rep-1');
    const held = reportUpdates().at(-1)!;
    expect(JSON.parse(held.rawData as string).parserReviewReason).toBe('Status rows could not be matched to bureaus; check account statuses');
  });

  it('backfills source_provider from the parsed content when the upload could not name it (PDFs)', async () => {
    setup({ report: report({ sourceProvider: null }), parsedValue: parsedBase({ detectedSource: { source: 'smartcredit', confidence: 'high', signatures: [] } }) });
    await analyzeCreditReport('rep-1');
    expect(reportUpdates()).toContainEqual({ sourceProvider: 'smartcredit' });
  });

  it('never overwrites a source_provider the upload already recorded', async () => {
    setup({ report: report({ sourceProvider: 'identityiq' }), parsedValue: parsedBase({ detectedSource: { source: 'smartcredit', confidence: 'high', signatures: [] } }) });
    await analyzeCreditReport('rep-1');
    expect(reportUpdates().some((values) => 'sourceProvider' in values)).toBe(false);
  });

  it('marks an AnnualCreditReport file as an annual disclosure and holds it for review', async () => {
    setup({ report: report({ isAnnualDisclosure: false }), parsedValue: parsedBase({ detectedSource: { source: 'annualcreditreport', confidence: 'medium', signatures: [], specificSources: ['annualcreditreport'] } }) });
    await analyzeCreditReport('rep-1');
    expect(reportUpdates()).toContainEqual({ isAnnualDisclosure: true });
    expect(reportUpdates().at(-1)).toMatchObject({ parserReviewStatus: 'needs_review' });
  });

  const annualSource = { source: 'annualcreditreport', confidence: 'medium', signatures: [], specificSources: ['annualcreditreport'] };

  it('extends the sent disputes in the flag write transaction when analysis turns annual disclosure on', async () => {
    setup({ report: report({ isAnnualDisclosure: false }), parsedValue: parsedBase({ detectedSource: annualSource }) });
    await analyzeCreditReport('rep-1');
    expect(annualMock.extendDisputesForAnnualReport).toHaveBeenCalledTimes(1);
    const [executor, clientId, reportId] = annualMock.extendDisputesForAnnualReport.mock.calls[0] as unknown[];
    expect([clientId, reportId]).toEqual(['c-1', 'rep-1']);
    expect(executor).not.toBe(dbMock);
    // The audit row is written by the executor that moved the dates, so both commit or neither does.
    const audit = calls.log.find((call) => call.kind === 'insert' && call.table === adminActivityLog);
    expect(audit?.values).toMatchObject({ action: 'credit_report.annual_disclosure_detected', subjectType: 'credit_report', subjectId: 'rep-1', actorUserId: null });
    expect(JSON.parse(String((audit?.values as { metadata: string }).metadata))).toEqual({ clientId: 'c-1', extendedDisputes: 2 });
  });

  it.each([
    ['the report is already an annual disclosure', true, annualSource],
    ['the file is not an annual disclosure', false, goodSource],
  ])('moves no dispute date when %s', async (_name, isAnnualDisclosure, detectedSource) => {
    setup({ report: report({ isAnnualDisclosure }), parsedValue: parsedBase({ detectedSource }) });
    await analyzeCreditReport('rep-1');
    expect(annualMock.extendDisputesForAnnualReport).not.toHaveBeenCalled();
  });

  it.each([
    ['another provider also has specific marks (Privacy Guard with the legal line)', { source: 'annualcreditreport', confidence: 'high', signatures: [], specificSources: ['annualcreditreport', 'privacyguard'] }],
    ['the detection is low confidence', { source: 'annualcreditreport', confidence: 'low', signatures: [], specificSources: ['annualcreditreport'] }],
  ])('does not flag an annual disclosure when %s', async (_name, detectedSource) => {
    setup({ report: report({ isAnnualDisclosure: false }), parsedValue: parsedBase({ detectedSource }) });
    await analyzeCreditReport('rep-1');
    expect(reportUpdates()).not.toContainEqual({ isAnnualDisclosure: true });
  });

  it('recomputes negativity when the provider was only a low-confidence guess (generic reader fallback)', async () => {
    const keywordGuess = { ...account, isNegative: true }; // the generic reader's keyword scan said negative; the status fields say clean
    setup({
      alreadyClaimed: true,
      parsedValue: parsedBase({ detectedSource: { source: 'smartcredit', confidence: 'low', signatures: [] } }),
      normalizedValue: { accounts: [{ account: keywordGuess }], negativeItems: [], warnings: [] },
    });
    await analyzeCreditReport('rep-1', { reviewDecision: 'approved', claimed: true });
    expect((inserted(creditAccounts)[0].values as { isNegative: boolean }).isNegative).toBe(false);
  });

  it('keeps the dedicated parser\'s negativity when the provider was detected with confidence', async () => {
    const parserVerdict = { ...account, isNegative: true };
    setup({
      alreadyClaimed: true,
      parsedValue: parsedBase({ detectedSource: { source: 'smartcredit', confidence: 'medium', signatures: [] } }),
      normalizedValue: { accounts: [{ account: parserVerdict }], negativeItems: [], warnings: [] },
    });
    await analyzeCreditReport('rep-1', { reviewDecision: 'approved', claimed: true });
    expect((inserted(creditAccounts)[0].values as { isNegative: boolean }).isNegative).toBe(true);
  });

  it('records SCANNED_PDF_UNSUPPORTED when a PDF has no readable text', async () => {
    setup({ report: report({ fileType: 'pdf' }), parsedValue: parsedBase() });
    pdfReader.error = new ScannedPdfError(); // what extractPdfText throws for a PDF with no text layer
    await expect(analyzeCreditReport('rep-1')).rejects.toMatchObject({ code: 'SCANNED_PDF_UNSUPPORTED' });
    expect(reportUpdates().at(-1)).toMatchObject({ parseStatus: 'failed', parseError: 'SCANNED_PDF_UNSUPPORTED' });
  });

  it('logs a scanned PDF as a warning, not a server error', async () => {
    setup({ report: report({ fileType: 'pdf' }), parsedValue: parsedBase() });
    pdfReader.error = new ScannedPdfError();
    await expect(analyzeCreditReport('rep-1')).rejects.toMatchObject({ code: 'SCANNED_PDF_UNSUPPORTED' });
    expect(logMock.logServerEvent).toHaveBeenCalledWith(expect.objectContaining({ level: 'warn', event: 'server.lib.credit.analysis.unsupported_pdf' }));
    expect(logMock.logServerEvent).not.toHaveBeenCalledWith(expect.objectContaining({ level: 'error' }));
  });

  it('records PDF_TOO_MANY_PAGES as the parse error and logs it as a warning', async () => {
    setup({ report: report({ fileType: 'pdf' }), parsedValue: parsedBase() });
    pdfReader.error = new PdfTooLargeError(501);
    await expect(analyzeCreditReport('rep-1')).rejects.toMatchObject({ code: 'PDF_TOO_MANY_PAGES' });
    expect(reportUpdates().at(-1)).toMatchObject({ parseStatus: 'failed', parseError: 'PDF_TOO_MANY_PAGES' });
    expect(logMock.logServerEvent).toHaveBeenCalledWith(expect.objectContaining({ level: 'warn', event: 'server.lib.credit.analysis.unsupported_pdf' }));
    expect(logMock.logServerEvent).not.toHaveBeenCalledWith(expect.objectContaining({ level: 'error' }));
  });
});

describe('analyzeCreditReport: encrypted text planted in a report', () => {
  const planted = encrypt('another client secret')!;
  it.each([
    ['a consumer middle name', { consumerProfile: { names: [{ firstName: 'Jane', middleName: planted, lastName: 'Smith', bureau: 'transunion' }], addresses: [], employers: [] } }],
    ['a creditor name', { negativeItems: [{ ...negative, creditorName: planted }] }],
    ['a damaged envelope', { accounts: [{ ...account, creditorName: planted.slice(0, -1) }] }],
    ['the failure marker', { accounts: [{ ...account, creditorName: '[decryption-failed]' }] }],
  ])('refuses the whole import for %s and stores none of it', async (_label, extra) => {
    setup({ parsedValue: parsedBase(extra) });
    await expect(analyzeCreditReport('rep-1')).rejects.toMatchObject({ code: 'REPORT_TEXT_ENCRYPTED' });
    expect(dbMock.insert).not.toHaveBeenCalled();
    expect(reportUpdates().at(-1)).toMatchObject({ parseStatus: 'failed', parseError: 'REPORT_TEXT_ENCRYPTED' });
    expect(logMock.logServerEvent).not.toHaveBeenCalledWith(expect.objectContaining({ level: 'error' }));
  });
});

describe('analyzeCreditReport: claiming the report', () => {
  it('refuses to replace a detected charge’s absence proof before parsing or clearing a billing retry', async () => {
    setup({ report: report({ parseStatus: 'completed', parseError: 'Billing checks pending', parsedAt: CLAIMED_AT }), parsedValue: parsedBase() });
    dbMock.transaction.mockReset().mockImplementationOnce(async run => run({ ...dbMock, select: vi.fn()
      .mockReturnValueOnce(selectChain([report({ parseStatus: 'completed', parseError: 'Billing checks pending' })]))
      .mockReturnValueOnce(selectChain([{ id: 'proof-charge' }])) }));
    await expect(analyzeCreditReport('rep-1')).rejects.toThrow(/cited as evidence/i);
    expect(parserSpy.parseHtmlCreditReport).not.toHaveBeenCalled();
    expect(lockReleases()).toEqual([]);
    expect(dbMock.delete).not.toHaveBeenCalled();
    expect(billingMock.runPostImportBilling).not.toHaveBeenCalled();
  });

  it('checks evidence again under the write lock even during an approval hold', async () => {
    setup({ alreadyClaimed: true, report: report({ parsedAt: CLAIMED_AT }), parsedValue: parsedBase({ detectedSource: lowConfidence }) });
    dbMock.transaction.mockImplementationOnce(async run => run({ ...dbMock, select: vi.fn()
      .mockReturnValueOnce(selectChain([{ id: 'rep-1' }])).mockReturnValueOnce(selectChain([]))
      .mockReturnValueOnce(selectChain([{ id: 'engagement' }])) }));
    await expect(analyzeCreditReport('rep-1', { claimed: true })).rejects.toThrow(/cited as evidence/i);
    expect(reportUpdates().at(-1)).toMatchObject({ parseStatus: 'completed', parseStartedAt: null });
    expect(reportUpdates().at(-1)).not.toHaveProperty('rawData');
  });

  it('claims with a start time so a dead parse can be taken over', async () => {
    setup({ parsedValue: parsedBase() });
    await analyzeCreditReport('rep-1');
    expect(reportUpdates()[0]).toMatchObject({ parseStatus: 'processing', parseStartedAt: expect.any(Date) });
    // A rejected report is moved back under the live-file-hash index by the claim itself, before any row is touched.
    expect(reportUpdates()[0]).toHaveProperty('parserReviewStatus');
  });

  it('throws ReportBusyError, parses nothing and marks nothing failed when another parse holds the report', async () => {
    setup({ parsedValue: parsedBase(), claim: false });
    await expect(analyzeCreditReport('rep-1')).rejects.toBeInstanceOf(ReportBusyError);
    expect(parserSpy.parseHtmlCreditReport).not.toHaveBeenCalled();
    expect(reportUpdates()).toHaveLength(1);
    expect(calls.log.filter((c) => c.kind === 'delete')).toHaveLength(0);
  });
});

describe('analyzeCreditReport: findings fire during ingestion', () => {
  it('uses the item reference rather than a creditor in held-finding task text', async () => {
    const { collectItemFindings } = await import('@/lib/letter-findings');
    const { tasks } = await import('@/db/schema');
    setup({ parsedValue: parsedBase() });
    timelineMock.loadTimelineFindings.mockImplementationOnce(async () => {
      dbMock.select.mockReturnValueOnce(selectChain([{ id: 'item-123', creditorName: 'Private Bank' }]));
      return [];
    });
    vi.mocked(collectItemFindings).mockResolvedValueOnce([{ itemId: 'item-123', tier: 'interpretive', review: null }] as never);
    await analyzeCreditReport('rep-1');
    const task = JSON.stringify(inserted(tasks)[0]?.values);
    expect(task).not.toContain('Private Bank');
    expect(task).toContain('item-123');
  });
  it('writes parse_status completed before cross-bureau and timeline loaders run', async () => {
    setup({ parsedValue: parsedBase() });
    let statusAtLoad: Record<string, unknown> | undefined;
    loaderMock.loadComparableTradelines.mockImplementationOnce(async () => {
      statusAtLoad = reportUpdates().at(-1);
      return [];
    });
    await analyzeCreditReport('rep-1');
    expect(statusAtLoad).toEqual({ parseStatus: 'completed' });
    expect(timelineMock.loadTimelineFindings).toHaveBeenCalledTimes(1);
  });

  it('marks the report failed when detection throws after it was marked completed', async () => {
    setup({ parsedValue: parsedBase() });
    loaderMock.loadComparableTradelines.mockRejectedValueOnce(new Error('loader down'));
    await expect(analyzeCreditReport('rep-1')).rejects.toThrow('loader down');
    expect(reportUpdates().at(-1)).toMatchObject({ parseStatus: 'failed', parseError: 'Credit report processing failed' });
    expect(billingMock.runPostImportBilling).not.toHaveBeenCalled();
  });
});

describe('analyzeCreditReport: parse_started_at is the lock', () => {
  it('keeps the lock through the early completed write, the final status and billing, and releases it last', async () => {
    setup({ parsedValue: parsedBase() });
    let updatesAtBilling = 0;
    billingMock.runPostImportBilling.mockImplementationOnce(async () => { updatesAtBilling = reportUpdates().length; });
    await analyzeCreditReport('rep-1');
    const updates = reportUpdates();
    // The early completed write must not release the lock: a second pipeline would run beside this one.
    expect(updates.find((values) => values.parseStatus === 'completed' && !('parserReviewStatus' in values))).not.toHaveProperty('parseStartedAt');
    const final = updates.find((values) => values.parserReviewStatus === 'approved')!;
    expect(final).toMatchObject({ parseStatus: 'completed' });
    // Deletion and re-parse stay shut out until billing has read the report: the final status does not release the lock.
    expect(final).not.toHaveProperty('parseStartedAt');
    expect(updatesAtBilling).toBe(updates.indexOf(final) + 1);
    expect(updates.at(-1)).toEqual({ parseStartedAt: null, parseError: null });
    expect(updates.indexOf(updates.at(-1)!)).toBeGreaterThan(updatesAtBilling - 1);
    expect(whereOf(lockReleases().at(-1)).params).toContainEqual(expect.anything());
  });

  it('releases the lock even when billing logs a failure, and a failed release never marks the import failed', async () => {
    setup({ parsedValue: parsedBase() });
    await analyzeCreditReport('rep-1');
    expect(lockReleases()).toHaveLength(1);

    calls.log.length = 0;
    setup({ parsedValue: parsedBase() });
    dbMock.update.mockImplementation((table: unknown) => recording('update', table, (entry: Call) => {
      if ((entry.values as Record<string, unknown>)?.parseStartedAt === null) throw new Error('release down');
      return [{ id: 'rep-1' }];
    }));
    await expect(analyzeCreditReport('rep-1')).resolves.toBeUndefined();
    expect(reportUpdates().some((values) => values.parseStatus === 'failed')).toBe(false);
    expect(logMock.logServerEvent).toHaveBeenCalledWith(expect.objectContaining({ event: 'parse_lock_release_failed', resourceId: 'rep-1' }));
  });

  it('releases the lock when the parse stops for review', async () => {
    setup({ parsedValue: parsedBase({ detectedSource: lowConfidence }) });
    await analyzeCreditReport('rep-1');
    expect(reportUpdates().at(-1)).toMatchObject({ parserReviewStatus: 'needs_review', parseStartedAt: null });
  });

  it('releases the lock when the pipeline fails after the early completed write', async () => {
    setup({ parsedValue: parsedBase() });
    loaderMock.loadComparableTradelines.mockRejectedValueOnce(new Error('loader down'));
    await expect(analyzeCreditReport('rep-1')).rejects.toThrow('loader down');
    expect(reportUpdates().at(-1)).toMatchObject({ parseStatus: 'failed', parseStartedAt: null });
  });
});

describe('analyzeCreditReport: report date', () => {
  const summary = (date: string) => ({ transunion: { reportDate: date }, experian: { reportDate: '11/02/2026' }, equifax: {} });

  it('fills a blank report date from the parsed bureau summary before billing', async () => {
    setup({ parsedValue: parsedBase({ bureauSummary: summary('11/05/2026'), derogatoryAccounts: [] }) });
    await analyzeCreditReport('rep-1');
    expect(reportUpdates()).toContainEqual({ reportDate: new Date(Date.UTC(2026, 10, 5)) });
    const dateIndex = calls.log.findIndex((c) => (c.values as Record<string, unknown> | undefined)?.reportDate);
    const finalIndex = calls.log.findIndex((c) => (c.values as Record<string, unknown> | undefined)?.parserReviewStatus === 'approved');
    expect(dateIndex).toBeGreaterThan(-1);
    expect(dateIndex).toBeLessThan(finalIndex);
  });

  it('never overwrites a report date staff already entered', async () => {
    setup({ report: report({ reportDate: new Date('2026-01-01') }), parsedValue: parsedBase({ bureauSummary: summary('11/05/2026'), derogatoryAccounts: [] }) });
    await analyzeCreditReport('rep-1');
    expect(reportUpdates().some((values) => 'reportDate' in values)).toBe(false);
  });

  it('leaves it blank when the report has no readable date', async () => {
    setup({ parsedValue: parsedBase() });
    await analyzeCreditReport('rep-1');
    expect(reportUpdates().some((values) => 'reportDate' in values)).toBe(false);
  });
});

describe('analyzeCreditReport: persistence for both providers', () => {
  it('stores inquiries and personal info for a plain SmartCredit-style result', async () => {
    setup({
      parsedValue: parsedBase({
        inquiries: [{ creditorName: 'Capital One', inquiryDate: new Date('2025-06-01'), bureau: 'Experian', inquiryType: 'hard' }],
        consumerProfile: {
          names: [{ firstName: 'Jane', lastName: 'Doe', bureau: 'experian' }],
          addresses: [{ street: '12 Main St', city: 'Austin', state: 'TX', zipCode: '78701', addressType: 'current', bureau: 'experian' }],
          employers: [{ name: 'Acme', bureau: 'experian' }],
          dateOfBirth: new Date('1990-05-17T00:00:00Z'),
        },
      }),
      normalizedValue: { accounts: [{ account }], negativeItems: [], warnings: [] },
    });
    await analyzeCreditReport('rep-1');
    const inquiryRows = inserted(inquiryDisputes);
    expect(inquiryRows).toHaveLength(1);
    const { decrypt } = await import('@/lib/encryption');
    const inquiryValues = inquiryRows[0].values as { creditorName: string; bureau: string; clientId: string; creditReportId: string };
    expect(inquiryValues).toMatchObject({ bureau: 'experian', clientId: 'c-1', creditReportId: 'rep-1' });
    expect(inquiryValues.creditorName).not.toContain('Capital One');
    expect(decrypt(inquiryValues.creditorName)).toBe('Capital One');
    const personal = inserted(personalInfoDisputes).map((c) => c.values as { type: string; bureau: string; value: string });
    expect(personal.map((row) => row.type).sort()).toEqual(['current_address', 'date_of_birth', 'employer', 'name']);
    // Values are stored encrypted, never in the clear.
    expect(personal.every((row) => !['Jane Doe', 'Acme', '1990-05-17'].includes(row.value))).toBe(true);
  });

  it('keeps using the parser-built lists when the provider supplies them (IdentityIQ)', async () => {
    setup({
      parsedValue: parsedBase({
        derogatoryAccounts: [],
        inquiryDisputes: [{ type: 'inquiry', creditorName: 'Chase', bureau: 'equifax', isPastFcraLimit: false }],
        personalInfoDisputes: [{ type: 'name', bureau: 'equifax', value: 'J Doe' }],
      }),
      normalizedValue: { accounts: [{ account }], negativeItems: [], warnings: [] },
    });
    await analyzeCreditReport('rep-1');
    expect(inserted(inquiryDisputes)).toHaveLength(1);
    expect(inserted(personalInfoDisputes)).toHaveLength(1);
  });

  it('stores one public record row per reporting bureau, for any provider that returns them', async () => {
    setup({
      parsedValue: parsedBase({
        publicRecords: [{ type: 'Civil Judgment', status: 'Satisfied', transunionFiled: '03/15/2020', experianFiled: '-', equifaxFiled: '03/16/2020' }],
      }),
      normalizedValue: { accounts: [{ account }], negativeItems: [], warnings: [] },
    });
    await analyzeCreditReport('rep-1');
    const rows = (inserted(publicRecords)[0].values as Array<Record<string, unknown>>);
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.bureau).sort()).toEqual(['equifax', 'transunion']);
    expect(rows[0]).toMatchObject({ clientId: 'c-1', creditReportId: 'rep-1', recordType: 'Civil Judgment', status: 'Satisfied', amount: null });
    expect(decryptPublicRecordData(rows[0] as Record<string, unknown>).courtName).toBeNull();
  });

  it('links each negative item to its own account when one creditor holds two accounts on a bureau', async () => {
    const chaseA = { ...account, creditorName: 'Chase', accountNumber: '426600******1111', tradelineGroup: 'identityiq-0' };
    const chaseB = { ...account, creditorName: 'Chase', accountNumber: '426600******2222', accountStatus: 'charge_off', paymentStatus: 'charge_off', tradelineGroup: 'identityiq-1' };
    const chargeOff = { itemType: 'charge_off', creditorName: 'Chase', accountNumber: '426600******2222', amount: 250000, bureau: 'transunion', tradelineGroup: 'identityiq-1', riskSeverity: 'high' };
    const view = (accountNumber: string, isDerogatory: boolean) => ({ accountNumber, isDerogatory, accountDate: '07/01/2018', accountStatus: isDerogatory ? 'Derogatory' : 'Open' });
    setup({
      parsedValue: parsedBase({
        accounts: [chaseA, chaseB],
        negativeItems: [chargeOff],
        derogatoryAccounts: [
          // Listed first and sharing the creditor name: a name-only match would pick this one.
          { creditorName: 'Chase', tradelineGroup: 'identityiq-0', uniqueStatus: 'Late 30 Days', transunion: view('426600******1111', false), experian: view('426600******1111', true), equifax: view('426600******1111', false) },
          { creditorName: 'Chase', tradelineGroup: 'identityiq-1', uniqueStatus: 'Collection/Chargeoff', transunion: view('426600******2222', true), experian: view('426600******2222', false), equifax: view('426600******2222', false) },
        ],
      }),
      normalizedValue: { accounts: [{ account: chaseA }, { account: chaseB }], negativeItems: [{ item: chargeOff }], warnings: [] },
    });
    await analyzeCreditReport('rep-1');
    const accountIds = inserted(creditAccounts).map((c) => (c.values as { id: string }).id);
    expect(accountIds).toHaveLength(2);
    const [item] = inserted(negativeItems).map((c) => c.values as Record<string, unknown>);
    expect(item).toMatchObject({ creditAccountId: accountIds[1], onTransunion: true, onExperian: false, onEquifax: false });
  });

  /** Runs a real IdentityIQ parse through ingestion; only the DB, storage and normalization are stand-ins. */
  const ingestParsed = async (html: string) => {
    const parsedReport = parseIdentityIQReport(html);
    setup({
      parsedValue: { ...parsedBase(), ...parsedReport, detectedSource: goodSource },
      normalizedValue: {
        accounts: parsedReport.accounts.map(a => ({ account: a })),
        negativeItems: parsedReport.negativeItems.map(i => ({ item: i })),
        warnings: [],
      },
    });
    await analyzeCreditReport('rep-1');
    return parsedReport;
  };
  const storedAccounts = () => inserted(creditAccounts).map(c => c.values as { id: string; bureau: string; tradelineKey: string | null });
  const row = (cells: [string, string, string]): [string, string, string] => cells;

  it('stores one negative item for a tradeline whose bureaus print different masks', async () => {
    const parsedReport = await ingestParsed(identityIqReport([
      tradeline('CHASE CARD', [
        ['Account #:', row(['426600******', '426600XXXXXX', '4266********'])],
        ['Account Status:', row(['Closed - Charge Off', 'Closed - Charge Off', 'Closed - Charge Off'])],
        ['Past Due:', row(['$500.00', '$500.00', '$500.00'])],
        ['Payment Status:', row(['Collection/Chargeoff', 'Collection/Chargeoff', 'Collection/Chargeoff'])],
      ]),
    ]));
    expect(parsedReport.negativeItems).toHaveLength(3);
    const items = inserted(negativeItems).map(c => c.values as Record<string, unknown>);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ onTransunion: true, onExperian: true, onEquifax: true });
    const transunion = storedAccounts().find(a => a.bureau === 'transunion');
    expect(items[0].creditAccountId).toBe(transunion?.id);
  });

  it('stores one row per bureau group when one tradeline is late on one bureau and charged off on the others', async () => {
    await ingestParsed(identityIqReport([
      tradeline('CHASE CARD', [
        ['Account #:', row(['4266****', '4266****', '4266****'])],
        ['Account Status:', row(['Open', 'Closed - Charge Off', 'Closed - Charge Off'])],
        ['Past Due:', row(['$0.00', '$500.00', '$500.00'])],
        ['Payment Status:', row(['Late 30 Days', 'Collection/Chargeoff', 'Collection/Chargeoff'])],
        ['Date of First Delinquency:', row(['01/01/2023', '01/01/2023', '01/01/2023'])],
        ['Estimated Date of Removal:', row(['01/2030', '01/2030', '01/2030'])],
      ], { newest: '2024-03', months: 6, transunion: { fill: true, codes: { '2024-01': '30' } }, experian: { fill: true }, equifax: { fill: true } }),
    ]));
    const items = inserted(negativeItems).map(c => c.values as Record<string, unknown>);
    expect(items).toHaveLength(2);
    const late = items.find(i => i.itemType === 'late_payment');
    const chargeOff = items.find(i => i.itemType === 'charge_off');
    expect(late).toMatchObject({ onTransunion: true, onExperian: false, onEquifax: false });
    expect(chargeOff).toMatchObject({ onTransunion: false, onExperian: true, onEquifax: true });
    expect(late?.experianDate).toBeUndefined();
    expect(chargeOff?.transunionDate).toBeUndefined();
    expect((late?.dateOfFirstDelinquency as Date).toISOString()).toBe('2023-01-01T00:00:00.000Z');
    expect((chargeOff?.dateOfFirstDelinquency as Date).toISOString()).toBe('2023-01-01T00:00:00.000Z');
  });

  it('stores separate rows when one bureau reports a different DOFD for the same charge-off', async () => {
    await ingestParsed(identityIqReport([
      tradeline('CHASE CARD', [
        ['Account #:', row(['4266****', '4266****', '4266****'])],
        ['Account Status:', row(['Closed - Charge Off', 'Closed - Charge Off', 'Closed - Charge Off'])],
        ['Past Due:', row(['$500.00', '$500.00', '$500.00'])],
        ['Payment Status:', row(['Collection/Chargeoff', 'Collection/Chargeoff', 'Collection/Chargeoff'])],
        ['Date of First Delinquency:', row(['01/01/2023', '03/01/2023', '01/01/2023'])],
        ['Estimated Date of Removal:', row(['01/2030', '03/2030', '01/2030'])],
      ]),
    ]));
    const items = inserted(negativeItems).map(c => c.values as Record<string, unknown>);
    expect(items).toHaveLength(2);
    const shared = items.find(i => i.onTransunion);
    const odd = items.find(i => i.onExperian);
    expect(shared).toMatchObject({ onTransunion: true, onExperian: false, onEquifax: true });
    expect(odd).toMatchObject({ onTransunion: false, onExperian: true, onEquifax: false });
    expect((shared?.dateOfFirstDelinquency as Date).toISOString()).toBe('2023-01-01T00:00:00.000Z');
    expect((odd?.dateOfFirstDelinquency as Date).toISOString()).toBe('2023-03-01T00:00:00.000Z');
    expect((odd?.bureauStatedRemovalDate as Date).toISOString()).toBe('2030-03-01T00:00:00.000Z');
  });

  const chargeOffWithActivity = (active: [string, string, string]) => identityIqReport([
    tradeline('CHASE CARD', [
      ['Account #:', row(['4266****', '4266****', '4266****'])],
      ['Account Status:', row(['Closed - Charge Off', 'Closed - Charge Off', 'Closed - Charge Off'])],
      ['Past Due:', row(['$500.00', '$500.00', '$500.00'])],
      ['Payment Status:', row(['Collection/Chargeoff', 'Collection/Chargeoff', 'Collection/Chargeoff'])],
      ['Date Last Active:', active],
    ]),
  ]);

  it('stores separate rows when bureaus have no DOFD or removal date and different last-active dates', async () => {
    await ingestParsed(chargeOffWithActivity(['01/10/2019', '02/10/2019', '01/10/2019']));
    expect(inserted(negativeItems)).toHaveLength(2);
  });

  it('stores one row when no DOFD or removal date exists and last-active dates match', async () => {
    await ingestParsed(chargeOffWithActivity(['01/10/2019', '01/10/2019', '01/10/2019']));
    expect(inserted(negativeItems)).toHaveLength(1);
  });

  it('stores one row for a charge-off whose bureaus differ only in Last Reported date', async () => {
    await ingestParsed(identityIqReport([
      tradeline('CHASE CARD', [
        ['Account #:', row(['4266****', '4266****', '4266****'])],
        ['Account Status:', row(['Closed - Charge Off', 'Closed - Charge Off', 'Closed - Charge Off'])],
        ['Past Due:', row(['$500.00', '$500.00', '$500.00'])],
        ['Payment Status:', row(['Collection/Chargeoff', 'Collection/Chargeoff', 'Collection/Chargeoff'])],
        ['Last Reported:', row(['03/31/2024', '03/30/2024', '03/28/2024'])],
      ]),
    ]));
    const items = inserted(negativeItems).map(c => c.values as Record<string, unknown>);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ onTransunion: true, onExperian: true, onEquifax: true });
    const analysis = inserted(creditAnalyses)[0].values as { derogatoryCount: number; collectionsCount: number; recommendations: string };
    expect(analysis.derogatoryCount).toBe(1);
    expect(analysis.recommendations).toContain('You have 1 charge-off(s)');
  });

  it('counts a collection reported on three bureaus once in the analysis and recommendations', async () => {
    await ingestParsed(identityIqReport([
      tradeline('MIDLAND CREDIT MANAGEMENT', [
        ['Account #:', row(['MC1*****', 'MC1*****', 'MC1*****'])],
        ['Account Type:', row(['Collection', 'Collection', 'Collection'])],
        ['Account Status:', row(['Derogatory', 'Derogatory', 'Derogatory'])],
        ['Payment Status:', row(['Collection/Chargeoff', 'Collection/Chargeoff', 'Collection/Chargeoff'])],
        ['Date of First Delinquency:', row(['02/10/2021', '02/10/2021', '02/10/2021'])],
      ]),
    ]));
    expect(inserted(negativeItems)).toHaveLength(1);
    const analysis = inserted(creditAnalyses)[0].values as { collectionsCount: number; derogatoryCount: number; recommendations: string };
    expect(analysis.collectionsCount).toBe(1);
    expect(analysis.derogatoryCount).toBe(1);
    expect(analysis.recommendations).toContain('You have 1 collection account(s)');
  });

  it('stores the IdentityIQ parser\'s per-bureau negativity instead of recomputing it from raw statuses', async () => {
    await ingestParsed(identityIqReport([
      tradeline('CLEAN LENDER', [
        ['Account #:', row(['9999****', '9999****', '9999****'])],
        ['Account Status:', row(['Unknown', 'Unknown', 'Unknown'])],
        ['Past Due:', row(['$0.00', '$0.00', '$0.00'])],
        ['Payment Status:', row(['Unknown', 'Unknown', 'Unknown'])],
      ]),
    ]));
    const rows = inserted(creditAccounts).map(c => c.values as { isNegative: boolean });
    expect(rows).toHaveLength(3);
    expect(rows.every(r => r.isNegative === false)).toBe(true);
  });

  it('links two same-issuer cards with identical masks to their own account and derogatory record', async () => {
    await ingestParsed(identityIqReport([
      tradeline('CHASE CARD', [
        ['Account #:', row(['4266****', '4266****', '4266****'])],
        ['Account Status:', row(['Open', 'Open', 'Open'])],
        ['Past Due:', row(['$0.00', '$0.00', '$0.00'])],
        ['Payment Status:', row(['Current', 'Current', 'Current'])],
      ]),
      tradeline('CHASE CARD', [
        ['Account #:', row(['4266****', '4266****', '4266****'])],
        ['Account Status:', row(['Closed - Charge Off', 'Open', 'Open'])],
        ['Past Due:', row(['$900.00', '$0.00', '$0.00'])],
        ['Payment Status:', row(['Collection/Chargeoff', 'Current', 'Current'])],
      ]),
    ]));
    const items = inserted(negativeItems).map(c => c.values as Record<string, unknown>);
    expect(items).toHaveLength(1);
    const second = storedAccounts().filter(a => a.tradelineKey?.endsWith('identityiq-1'));
    expect(items[0]).toMatchObject({
      creditAccountId: second.find(a => a.bureau === 'transunion')?.id,
      onTransunion: true, onExperian: false, onEquifax: false,
    });
  });

  it('clears the previous public records when it parses again', async () => {
    setup({ parsedValue: parsedBase() });
    await analyzeCreditReport('rep-1');
    expect(calls.log.some((c) => c.kind === 'delete' && c.table === publicRecords)).toBe(true);
  });

  it('updates the analysis in place for a report that already has one', async () => {
    setup({ parsedValue: parsedBase() });
    await analyzeCreditReport('rep-1');
    expect(inserted(creditAnalyses)[0].values).toMatchObject({ creditReportId: 'rep-1' });
  });
});

describe('parseStoredCreditReport: text uploads', () => {
  it('escapes a .txt file before wrapping it, so it cannot add markup', async () => {
    storedFile.text = 'Name <script>alert(1)</script> & "Co" \'x\'';
    const { parseStoredCreditReport } = await import('@/lib/credit-analysis');
    parsed.value = parsedBase();
    await parseStoredCreditReport({ fileUrl: 'k', fileType: 'txt' });
    expect(parserSpy.parseHtmlCreditReport).toHaveBeenCalledWith('<pre>Name &lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;Co&quot; &#39;x&#39;</pre>');
  });

  it('leaves html and pdf uploads as they are', async () => {
    storedFile.text = '<html><b>x</b></html>';
    const { parseStoredCreditReport } = await import('@/lib/credit-analysis');
    parsed.value = parsedBase();
    await parseStoredCreditReport({ fileUrl: 'k', fileType: 'html' });
    expect(parserSpy.parseHtmlCreditReport).toHaveBeenCalledWith('<html><b>x</b></html>');
  });
});

describe('analyzeCreditReport: lock ownership', () => {
  it('does not replace child rows when a different worker claimed the report during parsing', async () => {
    setup({ parsedValue: parsedBase(), alreadyClaimed: true });
    const guard = selectChain([]);
    dbMock.transaction.mockImplementationOnce(async (run) => run({ ...dbMock, select: () => guard }));
    await expect(analyzeCreditReport('rep-1', { claimed: true, claimedAt: CLAIMED_AT })).rejects.toBeInstanceOf(ReportBusyError);
    expect(dbMock.delete).not.toHaveBeenCalled();
    expect(dbMock.insert).not.toHaveBeenCalled();
    expect(billingMock.runPostImportBilling).not.toHaveBeenCalled();
    expect(hooksMock.onCreditReportImported).not.toHaveBeenCalled();
    expect(whereOf(calls.log.find(c => c.table === 'select' && c.where && whereOf(c).sql.includes('parse_started_at'))).params).toContain(CLAIMED_AT.toISOString());
  });

  it('releases the lock only while parse_started_at still holds this run\'s claim time (claimed by the caller)', async () => {
    setup({ parsedValue: parsedBase(), alreadyClaimed: true });
    await analyzeCreditReport('rep-1', { reviewDecision: 'approved', claimed: true });
    const release = lockReleases().at(-1);
    expect(whereOf(release).sql).toContain('"parse_started_at"');
    expect(whereOf(release).params).toContainEqual(CLAIMED_AT.toISOString());
  });

  it('uses its own claim time when it claims the report itself', async () => {
    setup({ parsedValue: parsedBase() });
    await analyzeCreditReport('rep-1');
    const claim = calls.log.find((c) => c.kind === 'update' && c.table === creditReports)!;
    const claimedAt = (claim.values as { parseStartedAt: Date }).parseStartedAt;
    expect(whereOf(lockReleases().at(-1)).params).toContainEqual(claimedAt.toISOString());
  });

  it('guards the needs_review release and the failure write the same way', async () => {
    setup({ parsedValue: parsedBase({ detectedSource: lowConfidence }), alreadyClaimed: true });
    await analyzeCreditReport('rep-1', { claimed: true });
    expect(whereOf(lockReleases().at(-1)).params).toContainEqual(CLAIMED_AT.toISOString());

    calls.log.length = 0;
    setup({ parsedValue: parsedBase(), alreadyClaimed: true });
    loaderMock.loadComparableTradelines.mockRejectedValueOnce(new Error('loader down'));
    await expect(analyzeCreditReport('rep-1', { claimed: true })).rejects.toThrow('loader down');
    expect(whereOf(lockReleases().at(-1)).params).toContainEqual(CLAIMED_AT.toISOString());
  });

  it('a run that lost its lock writes no final status and runs no billing, and says so', async () => {
    setup({ parsedValue: parsedBase(), lostLock: true, alreadyClaimed: true });
    await expect(analyzeCreditReport('rep-1', { reviewDecision: 'approved', claimed: true })).rejects.toBeInstanceOf(ReportBusyError);
    expect(hooksMock.onCreditReportImported).not.toHaveBeenCalled();
    expect(billingMock.runPostImportBilling).not.toHaveBeenCalled();
    expect(logMock.logServerEvent).toHaveBeenCalledWith(expect.objectContaining({ event: 'parse_lock_lost', resourceId: 'rep-1' }));
  });

  it('a review-bound run that lost its lock does not run the import hook', async () => {
    setup({ parsedValue: parsedBase({ detectedSource: lowConfidence }), lostLock: true, alreadyClaimed: true });
    await expect(analyzeCreditReport('rep-1', { claimed: true })).rejects.toBeInstanceOf(ReportBusyError);
    expect(hooksMock.onCreditReportImported).not.toHaveBeenCalled();
    expect(logMock.logServerEvent).toHaveBeenCalledWith(expect.objectContaining({ event: 'parse_lock_lost' }));
  });

  it('a failing run that lost its lock does not mark the other run failed, but still reports its error', async () => {
    setup({ parsedValue: parsedBase(), lostLock: true, alreadyClaimed: true });
    loaderMock.loadComparableTradelines.mockRejectedValueOnce(new Error('loader down'));
    await expect(analyzeCreditReport('rep-1', { claimed: true })).rejects.toThrow('loader down');
    expect(logMock.logServerEvent).toHaveBeenCalledWith(expect.objectContaining({ event: 'parse_lock_lost' }));
  });

  it('refuses a claimed run whose report holds no lock at all', async () => {
    setup({ alreadyClaimed: true, report: report({ parseStartedAt: null }), parsedValue: parsedBase() });
    await expect(analyzeCreditReport('rep-1', { claimed: true })).rejects.toBeInstanceOf(ReportBusyError);
    expect(parserSpy.parseHtmlCreditReport).not.toHaveBeenCalled();
  });
});

describe('analyzeCreditReport: a claimed run whose first read fails', () => {
  it('releases the claim the caller made, guarded by that claim time, instead of leaving the report processing', async () => {
    setup({ parsedValue: parsedBase(), alreadyClaimed: true });
    dbMock.select.mockReset();
    dbMock.select.mockImplementationOnce(() => recording('insert', 'select', () => { throw new Error('db down'); }));
    await expect(analyzeCreditReport('rep-1', { reviewDecision: 'approved', claimed: true, claimedAt: CLAIMED_AT })).rejects.toThrow('db down');
    const failed = reportUpdates().at(-1);
    expect(failed).toMatchObject({ parseStatus: 'failed', parseStartedAt: null });
    expect(whereOf(calls.log.filter((c) => c.kind === 'update').at(-1)).params).toContainEqual(CLAIMED_AT.toISOString());
  });

  it('does not touch another run\'s claim when a new claim is refused', async () => {
    setup({ parsedValue: parsedBase(), claim: false });
    await expect(analyzeCreditReport('rep-1')).rejects.toBeInstanceOf(ReportBusyError);
    expect(reportUpdates().some((values) => values.parseStatus === 'failed')).toBe(false);
  });
});

describe('analyzeCreditReport: preserve previous ingestion', () => {
  it('keeps a previously reviewed snapshot intact until staff explicitly approve, even on a high-confidence retry', async () => {
    setup({ parsedValue: parsedBase(), report: report({ parserReviewStatus: 'needs_review', parsedAt: CLAIMED_AT }) });
    await analyzeCreditReport('rep-1');
    expect(reportUpdates().at(-1)).toMatchObject({ parserReviewStatus: 'needs_review', parseStartedAt: null });
    expect(dbMock.delete).not.toHaveBeenCalled();
    expect(dbMock.insert).not.toHaveBeenCalled();
    expect(billingMock.runPostImportBilling).not.toHaveBeenCalled();
  });

  it('refuses removal of draft-linked items and restores the completed report', async () => {
    setup({ parsedValue: parsedBase(), report: report({ parseStatus: 'completed', parserReviewStatus: 'approved' }) });
    const selection = JSON.stringify([{ negativeItemId: 'draft-item', bureaus: ['experian'], reasonCode: 'test',
      reasonText: 'test', evidenceDocumentIds: [], addedById: 'staff', addedAt: CLAIMED_AT.toISOString() }]);
    dbMock.select.mockReturnValueOnce(selectChain([]))
      .mockReturnValueOnce(selectChain([{ ...negative, creditorName: 'Another Bank', id: 'draft-item', source: 'parsed' }]))
      .mockReturnValueOnce(selectChain([])).mockReturnValueOnce(selectChain([{ selection }]));
    await expect(analyzeCreditReport('rep-1')).rejects.toThrow('could not be matched safely');
    expect(reportUpdates().at(-1)).toMatchObject({ parseStatus: 'completed', parseStartedAt: null });
    expect(billingMock.runPostImportBilling).not.toHaveBeenCalled();
  });

  it('keeps the existing analysis on hold and records that a full ingestion is still needed', async () => {
    setup({ parsedValue: parsedBase({ detectedSource: lowConfidence }), alreadyClaimed: true });
    await analyzeCreditReport('rep-1', { claimed: true });
    expect(calls.log.some((c) => c.kind === 'delete' && c.table === creditAnalyses)).toBe(false);
    expect(calls.log.some((c) => c.kind === 'insert' && c.table === creditAnalyses)).toBe(false);
    expect(JSON.parse(String(reportUpdates().at(-1)?.rawData))).toMatchObject({ ingestionPending: true });
  });

  it('reuses the matched item and original score observation without touching manual rows', async () => {
    setup({ parsedValue: parsedBase() });
    dbMock.select.mockReturnValueOnce(selectChain([{ ...account, id: 'existing', bureau: 'transunion' }]))
      .mockReturnValueOnce(selectChain([{ ...negative, id: 'original', source: 'parsed', bureau: 'transunion', onTransunion: true }]))
      .mockImplementation((fields) => selectChain(fields?.id === creditScoreHistory.id ? [{ id: 'score' }] : []));
    await analyzeCreditReport('rep-1', { reviewDecision: 'approved' });
    expect(inserted(negativeItems)).toHaveLength(0);
    expect(inserted(creditScoreHistory)).toHaveLength(0);
    expect(calls.log.filter(c => c.kind === 'delete' && [negativeItems, creditAnalyses].some(t => t === c.table))).toEqual([]);
    const updated = (table: unknown) => calls.log.find(c => c.kind === 'update' && c.table === table);
    expect(whereOf(updated(negativeItems)).params).toContain('original');
    expect(whereOf(updated(negativeItems)).params).toContain('parsed');
    const values = updated(negativeItems)?.values as Record<string, unknown>;
    expect(values.creditorName).not.toBe(negative.creditorName);
    expect(decryptNegativeItemData(values).creditorName).toBe(negative.creditorName);
    expect(whereOf(updated(creditScoreHistory)).params).toContain('score');
    expect(updated(creditScoreHistory)?.values).not.toHaveProperty('recordedAt');
  });
});
