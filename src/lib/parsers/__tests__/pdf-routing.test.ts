// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parsePdfText } from '@/lib/parsers/pdf-parser';
import { MAX_PDF_PAGES, PDF_TOO_MANY_PAGES, SCANNED_PDF_UNSUPPORTED } from '@/lib/parsers/pdf-text';
import { buildBlankPages, buildPdf } from './pdf-builder';

// Synthetic PDF text in the shape pdf-parse v2 returns for a three-bureau table (cells split by tabs).
// No real IdentityIQ or SmartCredit PDF was available (see ticket 12).
const row = (...cells: string[]) => cells.join('\t');
const IDENTITYIQ_PDF_TEXT = [
  'Provided by IdentityIQ',
  'Your IdentityIQ Report',
  row('TransUnion', 'Experian', 'Equifax'),
  row('Credit Score:', '701', '688', '702'),
  'CHASE CARD',
  row('TransUnion', 'Experian', 'Equifax'),
  row('Account #:', '4266****', '4266****', '4266****'),
  row('Account Type:', 'Charge Card', 'Charge Card', 'Charge Card'),
  row('Account Status:', 'Open', 'Open', 'Open'),
  row('Balance:', '$300.00', '$300.00', '$300.00'),
  row('Credit Limit:', '$6,000.00', '$6,000.00', '$6,000.00'),
  row('Date Opened:', '03/30/2024', '03/30/2024', '03/30/2024'),
  'MIDLAND CREDIT MGMT',
  row('TransUnion', 'Experian', 'Equifax'),
  row('Account #:', '8841****', '-', '8841****'),
  row('Account Type:', 'Collection', '-', 'Collection'),
  row('Account Status:', 'Collection', '-', 'Collection'),
  row('Balance:', '$812.00', '-', '$812.00'),
  row('Original Creditor:', 'COMENITY BANK', '-', 'COMENITY BANK'),
  row('Date of First Delinquency:', '06/01/2021', '-', '07/01/2021'),
  row('Removal Date:', '06/2028', '-', '07/2028'),
  'Inquiries',
  row('DISCOVER', '01/12/2026', 'Experian'),
].join('\n');

const SMARTCREDIT_PDF_TEXT = [
  'Powered by SmartCredit',
  'SmartCredit Report',
  'WELLS FARGO AUTO',
  row('TransUnion', 'Equifax'),
  row('Account #:', '7720****', '7720****'),
  row('Account Type:', 'Auto Loan', 'Auto Loan'),
  row('Account Status:', 'Closed', 'Closed'),
  row('Payment Status:', 'Charged Off', '60 Days Late'),
  row('Balance:', '$4,100.00', '$4,100.00'),
].join('\n');

describe('PDF provider routing', () => {
  it('routes IdentityIQ PDF text to the IdentityIQ extractor with per-bureau accounts and scores', () => {
    const data = parsePdfText(IDENTITYIQ_PDF_TEXT);
    expect(data.detectedSource).toMatchObject({ source: 'identityiq', confidence: 'high' });
    expect(data.scores).toEqual({ transunion: 701, experian: 688, equifax: 702 });
    const chase = data.accounts.filter((a) => a.creditorName === 'CHASE CARD');
    expect(chase).toHaveLength(3);
    expect(chase.every((a) => !a.isNegative && a.accountStatus === 'open' && a.tradelineGroup === 'identityiq-pdf-1')).toBe(true);
    const midland = data.negativeItems.filter((i) => i.creditorName === 'MIDLAND CREDIT MGMT');
    expect(midland.map((i) => i.bureau)).toEqual(['transunion', 'equifax']);
    expect(midland[0]).toMatchObject({ itemType: 'collection', accountNumber: '8841****', originalCreditor: 'COMENITY BANK', amount: 81200, tradelineGroup: 'identityiq-pdf-2' });
    expect(midland[0].dateOfFirstDelinquency?.toISOString()).toBe('2021-06-01T00:00:00.000Z');
    expect(midland[1].bureauStatedRemovalDate?.toISOString()).toBe('2028-07-01T00:00:00.000Z');
    expect(data.negativeItems).toHaveLength(2);
    expect(data.inquiries).toEqual([expect.objectContaining({ creditorName: 'DISCOVER', bureau: 'experian' })]);
  });

  it('routes SmartCredit PDF text to the SmartCredit extractor for the bureaus it prints', () => {
    const data = parsePdfText(SMARTCREDIT_PDF_TEXT);
    expect(data.detectedSource?.source).toBe('smartcredit');
    expect(data.accounts.map((a) => [a.bureau, a.accountStatus, a.paymentStatus])).toEqual([
      ['transunion', 'charge_off', 'charge_off'],
      ['equifax', 'closed', '60_days_late'],
    ]);
    expect(data.accounts.every((a) => a.tradelineGroup === 'smartcredit-pdf-1' && a.accountType === 'auto_loan')).toBe(true);
    expect(data.negativeItems.map((i) => i.itemType)).toEqual(['charge_off', 'late_payment']);
  });

  it('skips a row whose values do not line up with the bureau columns instead of guessing', () => {
    const text = ['Provided by IdentityIQ', 'Your IdentityIQ Report', 'BANK', row('TransUnion', 'Experian', 'Equifax'),
      row('Account #:', '1111****', '1111****', '1111****'), 'Account Status: Open Charged Off Open'].join('\n');
    const data = parsePdfText(text);
    expect(data.accounts.every((a) => a.accountStatus === 'open' && !a.isNegative)).toBe(true);
  });

  it('holds the report for review when a status row does not line up with the bureau columns', () => {
    const text = ['Provided by IdentityIQ', 'Your IdentityIQ Report', 'BANK', row('TransUnion', 'Experian', 'Equifax'),
      row('Account #:', '1111****', '1111****', '1111****'), 'Account Status: Open Charged Off Open'].join('\n');
    const data = parsePdfText(text);
    expect(data.detectedSource).toMatchObject({ source: 'identityiq', confidence: 'low' });
    expect(data.detectedSource?.signatures).toContain('pdf:misaligned-rows');
    // The ambiguous value is still skipped, never guessed.
    expect(data.accounts.every((a) => !a.isNegative)).toBe(true);
    expect(parsePdfText(IDENTITYIQ_PDF_TEXT).detectedSource).toMatchObject({ confidence: 'high' });
  });

  it('does not hold the report for a misaligned non-status row such as free-text comments', () => {
    const text = ['Provided by IdentityIQ', 'Your IdentityIQ Report', 'BANK', row('TransUnion', 'Experian', 'Equifax'),
      row('Account #:', '1111****', '1111****', '1111****'), row('Account Status:', 'Open', 'Open', 'Open'), 'Comments: Account closed at consumer request'].join('\n');
    expect(parsePdfText(text).detectedSource).toMatchObject({ confidence: 'high' });
  });

  it('never copies one generic score into all three bureaus', () => {
    const data = parsePdfText('Some Credit Monitor\nCredit Score: 702\nAccount Name: GENERIC BANK\nBalance: $100.00\n'.repeat(2));
    expect(data.scores).toEqual({});
    expect(data.detectedSource?.confidence).toBe('low');
  });
});

// Real extraction runs in a child process (pdf-extract-runner.ts): the native addon pdf-parse loads has crashed
// the Vitest runner inside its worker threads. This also checks extraction the way a server process loads it.
function extractInChildProcess(pdf: Buffer): { ok: boolean; rawText?: string; source?: string; name?: string; code?: string } {
  const dir = mkdtempSync(path.join(tmpdir(), 'pdf-extract-'));
  try {
    const pdfPath = path.join(dir, 'report.pdf');
    writeFileSync(pdfPath, pdf);
    const tsx = path.join(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
    const runner = path.join(process.cwd(), 'src', 'lib', 'parsers', '__tests__', 'pdf-extract-runner.ts');
    const output = execFileSync(process.execPath, [tsx, '--conditions=react-server', runner, pdfPath], { cwd: process.cwd(), encoding: 'utf8', timeout: 120000 });
    return JSON.parse(output.trim().split('\n').at(-1)!);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('PDF text extraction (pdf-parse v2)', () => {
  it('extracts text from a real PDF and routes it by provider', () => {
    const result = extractInChildProcess(buildPdf(['Provided by IdentityIQ', 'Your IdentityIQ Report', 'Account summary for the consumer named in this report']));
    expect(result).toMatchObject({ ok: true, source: 'identityiq' });
    expect(result.rawText).toContain('Provided by IdentityIQ');
  });

  it('rejects an image-only or empty-text PDF with SCANNED_PDF_UNSUPPORTED', () => {
    expect(extractInChildProcess(buildPdf([]))).toMatchObject({ ok: false, name: 'ScannedPdfError', code: SCANNED_PDF_UNSUPPORTED });
  });

  it('refuses a PDF with more than 500 pages before extracting any text', () => {
    expect(MAX_PDF_PAGES).toBe(500);
    expect(extractInChildProcess(buildBlankPages(501))).toMatchObject({ ok: false, name: 'PdfTooLargeError', code: PDF_TOO_MANY_PAGES });
  });

  it('accepts a PDF at the page limit as far as the page check goes (blank pages are then "scanned")', () => {
    expect(extractInChildProcess(buildBlankPages(500))).toMatchObject({ ok: false, code: SCANNED_PDF_UNSUPPORTED });
  });

  it('extracts text in a separate Node process that loads pdf-parse from node_modules', () => {
    // Regression for the v2 worker setup used by pdf-text.ts (setWorker(getData())), outside the test runner.
    const dir = mkdtempSync(path.join(tmpdir(), 'pdf-parse-fork-'));
    try {
      const pdfPath = path.join(dir, 'report.pdf');
      writeFileSync(pdfPath, buildPdf(['Powered by SmartCredit', 'Forked extraction check']));
      const script = [
        "const { PDFParse } = require('pdf-parse');",
        "PDFParse.setWorker(require('pdf-parse/worker').getData());",
        "const data = new Uint8Array(require('fs').readFileSync(process.argv[1]));",
        'const parser = new PDFParse({ data });',
        "parser.getText({ pageJoiner: '' }).then(async (r) => { await parser.destroy(); process.stdout.write(r.text); })",
        '  .catch((e) => { console.error(e); process.exit(1); });',
      ].join('\n');
      const output = execFileSync(process.execPath, ['-e', script, pdfPath], { cwd: process.cwd(), encoding: 'utf8', timeout: 60000 });
      expect(output).toContain('Powered by SmartCredit');
      expect(output).toContain('Forked extraction check');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PDF consumer profile on the dedicated path', () => {
  it('keeps the consumer profile so an approved re-parse does not delete the stored one', () => {
    const text = ['Provided by IdentityIQ', 'Your IdentityIQ Report', 'Name: Jane Q Sample', '123 Main Street, Springfield, IL 62704', IDENTITYIQ_PDF_TEXT].join('\n');
    const data = parsePdfText(text);
    expect(data.detectedSource?.source).toBe('identityiq');
    expect(data.consumerProfile?.names).toEqual([expect.objectContaining({ firstName: 'Jane', lastName: 'Sample' })]);
    expect(data.consumerProfile?.addresses).toEqual([expect.objectContaining({ city: 'Springfield', state: 'IL', zipCode: '62704' })]);
  });
});

describe('PDF label collisions', () => {
  const text = [
    'Provided by IdentityIQ',
    'Your IdentityIQ Report',
    'CITI',
    row('TransUnion', 'Experian'),
    row('Account #:', '1111****', '1111****'),
    row('Account Status:', 'Charged Off', 'Charged Off'),
    row('Status Date:', '03/2024', '03/2024'),
    row('Account Status:', 'Open', 'Open'),
    row('Balance:', '$500.00', '$500.00'),
  ].join('\n');

  it('keeps the first status and ignores "Status Date" rows', () => {
    const data = parsePdfText(text);
    expect(data.accounts).toHaveLength(2);
    for (const account of data.accounts) expect(account).toMatchObject({ accountStatus: 'charge_off', isNegative: true });
  });
});
