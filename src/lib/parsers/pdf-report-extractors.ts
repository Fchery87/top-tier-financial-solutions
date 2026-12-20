// IdentityIQ and SmartCredit PDF extractors.
// Both providers print a three-bureau layout: a creditor line, a header naming the bureaus,
// then "Label: value | value | value" rows. pdf-parse separates table cells with tabs; runs of
// two or more spaces are also treated as cell breaks. A row whose values cannot be matched to
// the bureau columns one to one is skipped rather than guessed.

import type { ParsedAccount, ParsedAccountBureau, ParsedCreditData, ParsedInquiry } from './pdf-parser';
import type { SourceDetectionResult } from './detect-source';
import {
  buildBureauAccount,
  bureauForLabel,
  cleanValue,
  fieldForLabel,
  negativeItemsFor,
  scoresFromText,
  summarize,
  type BureauValues,
} from './bureau-columns';
import { parseMonthDayYearDate } from './report-date';

export type PdfProvider = 'identityiq' | 'smartcredit';

const SECTION_END = /^(?:inquiries|credit\s*inquiries|public\s*(?:records|information)|creditor\s*contacts|personal\s*information|summary)\b/i;
const SCORE_LABEL = /^(?:credit\s*score|vantagescore|fico|score)\b/i;
const LABEL_ROW = /^([A-Za-z][A-Za-z0-9 .#/()'-]*?):\s*(.*)$/;

function splitCells(value: string): string[] {
  return value.split(/\t+|\s{2,}/).map((cell) => cell.trim()).filter((cell) => cell.length > 0);
}

/** A header line names two or three bureaus and nothing else. */
function headerBureaus(line: string): ParsedAccountBureau[] | undefined {
  const tokens = line.includes('\t') || /\s{2,}/.test(line) ? splitCells(line) : line.trim().split(/\s+/);
  if (tokens.length < 2 || tokens.length > 3) return undefined;
  const bureaus = tokens.map(bureauForLabel);
  return bureaus.every(Boolean) ? (bureaus as ParsedAccountBureau[]) : undefined;
}

export function extractThreeBureauPdf(text: string, provider: PdfProvider, detectedSource?: SourceDetectionResult): ParsedCreditData {
  const lines = text.split(/\r?\n/).map((line) => line.replace(/\u00a0/g, ' ').trim());
  const accounts: ParsedAccount[] = [];
  const scores: ParsedCreditData['scores'] = {};
  let block: { creditor?: string; bureaus: ParsedAccountBureau[]; values: Partial<Record<ParsedAccountBureau, BureauValues>>; lines: string[] } | undefined;
  let tradelines = 0;
  // Status rows skipped for not lining up with the bureau columns. Those accounts would otherwise be built
  // as open and current, which invents good standing, so the report is held for review instead.
  let misalignedStatusRows = 0;

  const closeBlock = () => {
    if (block?.creditor) {
      tradelines += 1;
      const tradelineGroup = `${provider}-pdf-${tradelines}`;
      for (const bureau of block.bureaus) {
        const account = buildBureauAccount({ creditorName: block.creditor, bureau, values: block.values[bureau] ?? {}, tradelineGroup, sourceText: block.lines.join('\n') });
        if (account) accounts.push(account);
      }
    }
    block = undefined;
  };

  lines.forEach((line, index) => {
    if (!line) return;
    const bureaus = headerBureaus(line);
    if (bureaus) {
      closeBlock();
      block = { creditor: creditorBefore(lines, index), bureaus, values: {}, lines: [] };
      return;
    }
    if (!block) return;
    if (SECTION_END.test(line)) {
      closeBlock();
      return;
    }
    const row = line.match(LABEL_ROW);
    if (!row) return;
    const cells = splitCells(row[2]);
    if (cells.length !== block.bureaus.length) {
      const skipped = fieldForLabel(row[1]);
      if (skipped === 'accountStatus' || skipped === 'paymentStatus') misalignedStatusRows += 1;
      return;
    }
    block.lines.push(line);
    if (SCORE_LABEL.test(row[1])) {
      // A score block, not a tradeline: keep the per-bureau scores.
      block.creditor = undefined;
      block.bureaus.forEach((bureau, i) => {
        const score = parseInt(cells[i], 10);
        if (score >= 300 && score <= 850) scores[bureau] = score;
      });
      return;
    }
    const field = fieldForLabel(row[1]);
    if (!field) return;
    block.bureaus.forEach((bureau, i) => {
      const value = cleanValue(cells[i]);
      if (value) (block!.values[bureau] ??= {})[field] ??= value;
    });
  });
  closeBlock();

  return {
    scores: { ...scoresFromText(text), ...scores },
    accounts,
    negativeItems: negativeItemsFor(accounts),
    inquiries: extractPdfInquiries(lines),
    summary: summarize(accounts),
    rawText: text,
    detectedSource: misalignedStatusRows && detectedSource
      ? { ...detectedSource, confidence: 'low', signatures: [...detectedSource.signatures, 'pdf:misaligned-rows'] }
      : detectedSource,
  };
}

/** The creditor is the closest earlier line that is not a label row, a header or a section title. */
function creditorBefore(lines: string[], headerIndex: number): string | undefined {
  for (let i = headerIndex - 1; i >= Math.max(0, headerIndex - 3); i -= 1) {
    const line = lines[i];
    if (!line) continue;
    if (LABEL_ROW.test(line) || headerBureaus(line) || SECTION_END.test(line) || SCORE_LABEL.test(line)) return undefined;
    const name = cleanValue(line);
    return name && name.length >= 2 && name.length <= 100 ? name : undefined;
  }
  return undefined;
}

/** Inquiry rows: "Creditor<TAB>MM/DD/YYYY<TAB>Bureau" after an inquiries heading. */
function extractPdfInquiries(lines: string[]): ParsedInquiry[] {
  const inquiries: ParsedInquiry[] = [];
  let inSection = false;
  for (const line of lines) {
    if (/^(?:credit\s*)?inquiries\b/i.test(line)) { inSection = true; continue; }
    if (!inSection || !line) continue;
    if (SECTION_END.test(line)) break;
    const cells = splitCells(line);
    const dateCell = cells.find((cell) => /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(cell));
    const date = parseMonthDayYearDate(dateCell);
    if (!date || !cells[0] || cells[0] === dateCell) continue;
    const bureau = cells.map(bureauForLabel).find(Boolean);
    inquiries.push({ creditorName: cells[0].slice(0, 100), inquiryDate: date, ...(bureau ? { bureau } : {}) });
  }
  return inquiries;
}
