// IdentityIQ Credit Report Parser
// Handles HTML reports exported from IdentityIQ credit monitoring service
// Ported from PHP ParserController with IIQ-specific DOM selectors

import * as cheerio from 'cheerio';
import type { AnyNode } from 'domhandler';
import type {
  ParsedCreditData,
  ParsedAccount,
  ParsedNegativeItem,
  ParsedInquiry,
  BureauSummary,
  BureauMetrics,
  BureauCreditUtilization,
  CreditUtilization,
  DerogatoryAccount,
  PublicRecord,
  ExtendedParsedCreditData,
  PersonalInfoPerBureau,
  BureauPersonalInfo,
  PaymentHistorySummary,
  PaymentHistoryCode,
  PaymentHistoryGrid,
  PersonalInfoDisputeType,
  PersonalInfoDisputeItem,
  InquiryDisputeItem,
} from './pdf-parser';
import {
  StandardizedAccount,
  StandardizedConsumerProfile,
  isAccountNegative,
  calculateRiskLevel,
} from './metro2-mapping';
import { parseMonthDayYearDate, parseMonthYearDate, parseReportDate, parseYearDate } from './report-date';
import { extractAccountFields } from './account-fields';

// IdentityIQ-specific CSS selectors (matching actual HTML structure)
const IIQ_SELECTORS = {
  // Main sections
  creditScoreSection: '#CreditScore',
  summarySection: '#Summary',
  accountHistorySection: 'address-history',
  inquiriesSection: '#Inquiries',
  publicRecordsSection: '#PublicInformation',
  
  // Table structures
  fourColumnTable: 'table.rpt_content_table.rpt_table4column',
  accountTable: 'table.crPrint.ng-scope',
  dataTable: 'table.rpt_content_table.rpt_content_header.rpt_table4column.ng-scope',
  contactsTable: 'table.rpt_content_table.rpt_content_header.rpt_content_contacts',
  
  // Bureau header classes
  headerTransunion: '.headerTUC',
  headerExperian: '.headerEXP',
  headerEquifax: '.headerEQF',
  
  // Cell classes
  labelCell: 'td.label',
  infoCell: 'td.info',
  
  // Account headers
  accountHeader: 'div.sub_header.ng-binding.ng-scope',
  accountHeaderAlt: 'div.sub_header.ng-binding',
  
  // Content wrappers
  contentWrapper: '.rpt_content_wrapper',
  fullReportHeader: '.rpt_fullReport_header',
  
  // Two-year payment history
  paymentHistoryTable: 'table.rpt_content_table.addr_hsrty',
  paymentHistoryHeader: 'div.hstry-header.hstry-header-2yr',
};

// Derogatory detection patterns (from PHP)
const DEROGATORY_PATTERNS = [
  'collection/chargeoff',
  'chargeoff',
  'charge off',
  'late 30',
  'late 60',
  'late 90',
  'late 120',
  'late 150',
  'late 180',
];

// Bureau column indices (0-based, column 0 is label)
const BUREAU_COLUMNS = {
  transunion: 1,
  experian: 2,
  equifax: 3,
};

// Payment history CSS class patterns
const PAYMENT_HISTORY_CLASSES = {
  late30: 'hstry-30',
  late60: 'hstry-60',
  late90: 'hstry-90',
  late120: 'hstry-120',
  late150: 'hstry-150',
  late180: 'hstry-180',
  chargeOff: 'hstry-other',
  collection: 'hstry-co',
  ok: 'hstry-ok',
};

const IDENTITYIQ_PATTERNS = {
  dofd: /(?:date\s*of\s*first\s*delinquency|first\s*delinquency|dofd)\s*:?[\s\n]*(\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4})/i,
  removalDate: /(?:on\s*record\s*until|will\s*be\s*removed\s*by|scheduled\s*to\s*continue\s*until)\s*:?[\s\n]*(\d{1,2}[\/\-]\d{4}|\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4})/i,
};

const BUREAU_LABELS: Record<'transunion' | 'experian' | 'equifax', string[]> = {
  transunion: ['transunion', 'tu', 'tuc'],
  experian: ['experian', 'exp'],
  equifax: ['equifax', 'eq', 'eqf'],
};

type Bureau = 'transunion' | 'experian' | 'equifax';
const BUREAUS: readonly Bureau[] = ['transunion', 'experian', 'equifax'];

/** IdentityIQ prints a missing bureau value as blank, "-", "--" or "N/A". */
const EMPTY_CELL = /^(?:-+|—|n\/?a)?$/i;

function cellValue(text: string): string {
  const cleaned = text.replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
  return EMPTY_CELL.test(cleaned) ? '' : cleaned;
}

/** 4-column row label -> account field. First match wins, so the more specific labels come first. */
const ACCOUNT_ROW_LABELS: Array<[RegExp, string]> = [
  [/first\s*delinquency|\bdofd\b/, 'dateOfFirstDelinquency'],
  [/removal|on\s*record\s*until|scheduled\s*to\s*(?:continue|remain)/, 'removalDate'],
  [/original\s*creditor/, 'originalCreditor'],
  [/account\s*#|account\s*number/, 'accountNumber'],
  [/account\s*type\s*-\s*detail/, 'accountTypeDetail'],
  [/account\s*type/, 'accountType'],
  [/account\s*status/, 'accountStatus'],
  [/^balance/, 'balance'],
  [/credit\s*limit/, 'creditLimit'],
  [/high\s*(?:credit|balance)/, 'highCredit'],
  [/date\s*opened/, 'dateOpened'],
  [/payment\s*status/, 'paymentStatus'],
  [/monthly\s*payment/, 'monthlyPayment'],
  [/past\s*due/, 'pastDue'],
  [/last\s*reported/, 'lastReported'],
  [/date\s*last\s*active/, 'lastActive'],
  [/last\s*payment/, 'lastPayment'],
  [/comments|remarks/, 'comments'],
];

function accountFieldForLabel(label: string): string | undefined {
  const lower = label.toLowerCase();
  return ACCOUNT_ROW_LABELS.find(([pattern]) => pattern.test(lower))?.[1];
}

const MONTH_ABBREVIATIONS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

function bureauForLabel(label: string): Bureau | undefined {
  const lower = label.trim().toLowerCase();
  return BUREAUS.find(bureau => lower === bureau || BUREAU_LABELS[bureau].includes(lower));
}

/** One grid cell's code. The cell class decides; the printed text is the fallback. Blank or unknown cells have no data. */
function paymentCodeForCell(classes: string, text: string): PaymentHistoryCode | undefined {
  const classList = classes.split(/\s+/);
  for (const days of ['30', '60', '90', '120', '150', '180'] as const) {
    if (classList.includes(`hstry-${days}`)) return days;
  }
  if (classList.includes(PAYMENT_HISTORY_CLASSES.collection)) return 'COL';
  if (classList.includes(PAYMENT_HISTORY_CLASSES.chargeOff)) return 'CO';
  if (classList.includes(PAYMENT_HISTORY_CLASSES.ok)) return 'OK';
  const upper = text.trim().toUpperCase();
  if (upper === 'OK') return 'OK';
  if (['30', '60', '90', '120', '150', '180'].includes(upper)) return upper as PaymentHistoryCode;
  if (upper === 'CO') return 'CO';
  if (upper === 'C' || upper === 'COL') return 'COL';
  return undefined;
}

function gridYear(text: string): number | undefined {
  const digits = text.replace(/\D/g, '');
  if (digits.length === 4) return Number(digits);
  if (digits.length !== 2) return undefined;
  const year = Number(digits);
  return year <= 50 ? 2000 + year : 1900 + year;
}

interface PaymentHistoryRows {
  grid?: Partial<Record<Bureau, PaymentHistoryGrid>>;
  summary: Record<Bureau, PaymentHistorySummary>;
}

/**
 * Reads the two-year grid: a Month row, a Year row and one row per bureau, each found by its label.
 * Returns a month-keyed grid per bureau (YYYY-MM -> code) and the late counts derogatory detection uses.
 * No grid is returned when the table is missing or holds no codes.
 */
function extractPaymentHistoryRows(
  $: cheerio.CheerioAPI,
  $accountTable: cheerio.Cheerio<AnyNode>
): PaymentHistoryRows {
  const summary = { transunion: createEmptyPaymentHistory(), experian: createEmptyPaymentHistory(), equifax: createEmptyPaymentHistory() };
  let $historyTable = $accountTable.find(IIQ_SELECTORS.paymentHistoryTable).first();
  if ($historyTable.length === 0) $historyTable = $accountTable.nextUntil('table.crPrint').filter(IIQ_SELECTORS.paymentHistoryTable).first();
  if ($historyTable.length === 0) return { summary };

  let months: string[] = [];
  let years: string[] = [];
  const codesByBureau: Partial<Record<Bureau, Array<PaymentHistoryCode | undefined>>> = {};
  $historyTable.find('tr').each((_, row) => {
    const $cells = $(row).find('td');
    const label = $($cells[0]).text().trim().toLowerCase();
    const values = $cells.slice(1).toArray();
    if (label === 'month') months = values.map(cell => $(cell).text().trim().toLowerCase().slice(0, 3));
    else if (label === 'year') years = values.map(cell => $(cell).text().trim());
    else {
      const bureau = bureauForLabel(label);
      if (bureau) codesByBureau[bureau] = values.map(cell => paymentCodeForCell($(cell).attr('class') || '', $(cell).text()));
    }
  });

  const grid: Partial<Record<Bureau, PaymentHistoryGrid>> = {};
  for (const bureau of BUREAUS) {
    const codes = codesByBureau[bureau] ?? [];
    const history = summary[bureau];
    const bureauGrid: PaymentHistoryGrid = {};
    codes.forEach((code, index) => {
      if (!code) return;
      if (code === '30') history.lateCount30++;
      else if (code === '60') history.lateCount60++;
      else if (code === '90') history.lateCount90++;
      else if (code === '120') history.lateCount120++;
      else if (code === '150') history.lateCount150++;
      else if (code === '180') history.lateCount180++;
      else if (code === 'CO') history.chargeOffCount++;
      else if (code === 'COL') history.collectionCount++;
      const month = MONTH_ABBREVIATIONS.indexOf(months[index] ?? '');
      const year = gridYear(years[index] ?? '');
      if (month >= 0 && year) bureauGrid[`${year}-${String(month + 1).padStart(2, '0')}`] = code;
    });
    history.maxLateDays = computeMaxLateDays(history);
    if (Object.keys(bureauGrid).length > 0) grid[bureau] = bureauGrid;
  }
  return { summary, grid: Object.keys(grid).length > 0 ? grid : undefined };
}

const DEROGATORY_STATUS = /derogatory|collection|charge\s*-?\s*off|chargeoff|repossess|foreclos|bankrupt/i;

/** Whether one bureau reports this tradeline as negative: its status, its payment status or a late month in its grid. */
function isBureauDerogatory(data: Record<string, string>, history: PaymentHistorySummary): boolean {
  if (DEROGATORY_STATUS.test(data.accountStatus || '')) return true;
  const paymentStatus = (data.paymentStatus || '').toLowerCase();
  if (DEROGATORY_PATTERNS.some(pattern => paymentStatus.includes(pattern)) || DEROGATORY_STATUS.test(paymentStatus)) return true;
  if ((parseMoneyValue(data.pastDue) ?? 0) > 0) return true;
  return history.maxLateDays >= 30;
}

function createEmptyPaymentHistory(): PaymentHistorySummary {
  return {
    lateCount30: 0,
    lateCount60: 0,
    lateCount90: 0,
    lateCount120: 0,
    lateCount150: 0,
    lateCount180: 0,
    chargeOffCount: 0,
    collectionCount: 0,
    maxLateDays: 0,
  };
}

function computeMaxLateDays(history: PaymentHistorySummary): number {
  if (history.lateCount180 > 0 || history.chargeOffCount > 0 || history.collectionCount > 0) return 180;
  if (history.lateCount150 > 0) return 150;
  if (history.lateCount120 > 0) return 120;
  if (history.lateCount90 > 0) return 90;
  if (history.lateCount60 > 0) return 60;
  if (history.lateCount30 > 0) return 30;
  return 0;
}

export function parseIdentityIQReport(html: string): ExtendedParsedCreditData {
  const $ = cheerio.load(html);
  const text = $.text();

  // Extract all data using IIQ-specific methods
  const scores = extractIIQScores($);
  const bureauSummary = extractBureauSummary($);
  const bureauPersonalInfo = extractBureauPersonalInfo($);
  const consumerProfile = extractIIQConsumerProfile($);
  const { accounts, derogatoryAccounts, lateDaysByAccount } = extractIIQAccounts($);
  const creditUtilization = calculateCreditUtilization($);
  const publicRecords = extractPublicRecords($);
  const inquiries = extractIIQInquiries($);
  const negativeItems = buildNegativeItems(accounts, lateDaysByAccount);
  const personalInfoDisputes = buildPersonalInfoDisputes(bureauPersonalInfo);
  const inquiryDisputes = buildInquiryDisputes(inquiries);
  const summary = calculateIIQSummary(accounts, bureauSummary);

  return {
    scores,
    accounts,
    negativeItems,
    inquiries,
    summary,
    rawText: text,
    consumerProfile,
    bureauSummary,
    bureauPersonalInfo,
    creditUtilization,
    derogatoryAccounts,
    publicRecords,
    personalInfoDisputes,
    inquiryDisputes,
  } as ExtendedParsedCreditData;
}

function extractIIQScores($: cheerio.CheerioAPI): ParsedCreditData['scores'] {
  const scores: ParsedCreditData['scores'] = {};

  // Find the Credit Score section
  const $creditScoreSection = $(IIQ_SELECTORS.creditScoreSection);
  
  if ($creditScoreSection.length > 0) {
    // Find the 4-column table within the credit score section
    $creditScoreSection.find(IIQ_SELECTORS.fourColumnTable).each((_, table) => {
      const $table = $(table);
      
      $table.find('tr').each((_, row) => {
        const $row = $(row);
        const $cells = $row.find('td');
        
        if ($cells.length >= 4) {
          const labelText = $($cells[0]).text().trim().toLowerCase();
          
          if (labelText.includes('credit score')) {
            // Extract scores from each bureau column
            const tuScore = parseScore($($cells[BUREAU_COLUMNS.transunion]).text());
            const expScore = parseScore($($cells[BUREAU_COLUMNS.experian]).text());
            const eqScore = parseScore($($cells[BUREAU_COLUMNS.equifax]).text());
            
            if (tuScore) scores.transunion = tuScore;
            if (expScore) scores.experian = expScore;
            if (eqScore) scores.equifax = eqScore;
          }
        }
      });
    });
  }

  // Fallback: search all 4-column tables for credit score row
  if (!scores.transunion && !scores.experian && !scores.equifax) {
    $(IIQ_SELECTORS.fourColumnTable).each((_, table) => {
      const $table = $(table);
      
      $table.find('tr').each((_, row) => {
        const $row = $(row);
        const $cells = $row.find('td');
        
        if ($cells.length >= 4) {
          const labelText = $($cells[0]).text().trim().toLowerCase();
          
          if (labelText.includes('credit score') && !labelText.includes('factor')) {
            const tuScore = parseScore($($cells[1]).text());
            const expScore = parseScore($($cells[2]).text());
            const eqScore = parseScore($($cells[3]).text());
            
            if (tuScore && !scores.transunion) scores.transunion = tuScore;
            if (expScore && !scores.experian) scores.experian = expScore;
            if (eqScore && !scores.equifax) scores.equifax = eqScore;
          }
        }
      });
    });
  }

  return scores;
}

function extractBureauSummary($: cheerio.CheerioAPI): BureauSummary {
  const createEmptyMetrics = (): BureauMetrics => ({
    creditScore: undefined,
    lenderRank: undefined,
    scoreScale: undefined,
    reportDate: undefined,
    totalAccounts: 0,
    openAccounts: 0,
    closedAccounts: 0,
    delinquent: 0,
    derogatory: 0,
    collection: 0,
    balances: 0,
    payments: 0,
    publicRecords: 0,
    inquiries: 0,
  });

  const summary: BureauSummary = {
    transunion: createEmptyMetrics(),
    experian: createEmptyMetrics(),
    equifax: createEmptyMetrics(),
  };

  // Extract Credit Score, Lender Rank, Score Scale from Credit Score section
  extractCreditScoreData($, summary);
  
  // Extract Report Date from Personal Information section
  extractReportDates($, summary);

  // Find the Summary section for account counts
  const $summarySection = $(IIQ_SELECTORS.summarySection).closest(IIQ_SELECTORS.contentWrapper);
  
  if ($summarySection.length === 0) {
    // Fallback: find by header text
    $(IIQ_SELECTORS.contentWrapper).each((_, wrapper) => {
      const headerText = $(wrapper).find(IIQ_SELECTORS.fullReportHeader).text().toLowerCase();
      if (headerText.includes('summary')) {
        extractSummaryFromTable($, $(wrapper), summary);
      }
    });
  } else {
    extractSummaryFromTable($, $summarySection, summary);
  }

  return summary;
}

function extractCreditScoreData($: cheerio.CheerioAPI, summary: BureauSummary): void {
  const $creditScoreSection = $(IIQ_SELECTORS.creditScoreSection).closest(IIQ_SELECTORS.contentWrapper);
  
  if ($creditScoreSection.length === 0) return;
  
  $creditScoreSection.find(IIQ_SELECTORS.fourColumnTable).each((_, table) => {
    $(table).find('tr').each((_, row) => {
      const $cells = $(row).find('td');
      
      if ($cells.length >= 4) {
        const labelText = $($cells[0]).text().trim().toLowerCase();
        
        if (labelText.includes('credit score') && !labelText.includes('factor')) {
          summary.transunion.creditScore = parseScore($($cells[1]).text());
          summary.experian.creditScore = parseScore($($cells[2]).text());
          summary.equifax.creditScore = parseScore($($cells[3]).text());
        } else if (labelText.includes('lender rank')) {
          summary.transunion.lenderRank = cleanText($($cells[1]).text());
          summary.experian.lenderRank = cleanText($($cells[2]).text());
          summary.equifax.lenderRank = cleanText($($cells[3]).text());
        } else if (labelText.includes('score scale')) {
          summary.transunion.scoreScale = cleanText($($cells[1]).text());
          summary.experian.scoreScale = cleanText($($cells[2]).text());
          summary.equifax.scoreScale = cleanText($($cells[3]).text());
        }
      }
    });
  });
}

function extractReportDates($: cheerio.CheerioAPI, summary: BureauSummary): void {
  // Report dates are in the Personal Information section
  $(IIQ_SELECTORS.contentWrapper).each((_, wrapper) => {
    const $wrapper = $(wrapper);
    const headerText = $wrapper.find(IIQ_SELECTORS.fullReportHeader).text().toLowerCase();
    
    if (headerText.includes('personal information')) {
      $wrapper.find(IIQ_SELECTORS.fourColumnTable).each((_, table) => {
        $(table).find('tr').each((_, row) => {
          const $cells = $(row).find('td');
          
          if ($cells.length >= 4) {
            const labelText = $($cells[0]).text().trim().toLowerCase();
            
            if (labelText.includes('credit report date') || labelText.includes('report date')) {
              summary.transunion.reportDate = cleanText($($cells[1]).text());
              summary.experian.reportDate = cleanText($($cells[2]).text());
              summary.equifax.reportDate = cleanText($($cells[3]).text());
            }
          }
        });
      });
    }
  });
}

function extractBureauPersonalInfo($: cheerio.CheerioAPI): BureauPersonalInfo {
  const createEmptyPersonalInfo = (): PersonalInfoPerBureau => ({
    name: undefined,
    alsoKnownAs: [],
    formerName: [],
    dateOfBirth: undefined,
    currentAddress: undefined,
    previousAddresses: [],
    employers: [],
  });

  const personalInfo: BureauPersonalInfo = {
    transunion: createEmptyPersonalInfo(),
    experian: createEmptyPersonalInfo(),
    equifax: createEmptyPersonalInfo(),
  };

  // Find Personal Information section
  $(IIQ_SELECTORS.contentWrapper).each((_, wrapper) => {
    const $wrapper = $(wrapper);
    const headerText = $wrapper.find(IIQ_SELECTORS.fullReportHeader).text().toLowerCase();
    
    if (headerText.includes('personal information')) {
      $wrapper.find(IIQ_SELECTORS.fourColumnTable).each((_, table) => {
        $(table).find('tr').each((_, row) => {
          const $cells = $(row).find('td');
          
          if ($cells.length >= 4) {
            const labelText = $($cells[0]).text().trim().toLowerCase();
            
            // Extract Name
            if (labelText === 'name:') {
              personalInfo.transunion.name = cleanText($($cells[1]).text());
              personalInfo.experian.name = cleanText($($cells[2]).text());
              personalInfo.equifax.name = cleanText($($cells[3]).text());
            }
            
            // Extract Also Known As (AKA)
            if (labelText.includes('also known as') || labelText === 'aka:') {
              const tuAka = cleanText($($cells[1]).text());
              const expAka = cleanText($($cells[2]).text());
              const eqAka = cleanText($($cells[3]).text());
              if (tuAka) personalInfo.transunion.alsoKnownAs?.push(tuAka);
              if (expAka) personalInfo.experian.alsoKnownAs?.push(expAka);
              if (eqAka) personalInfo.equifax.alsoKnownAs?.push(eqAka);
            }
            
            // Extract Former Name
            if (labelText.includes('former')) {
              const tuFormer = cleanText($($cells[1]).text());
              const expFormer = cleanText($($cells[2]).text());
              const eqFormer = cleanText($($cells[3]).text());
              if (tuFormer) personalInfo.transunion.formerName?.push(tuFormer);
              if (expFormer) personalInfo.experian.formerName?.push(expFormer);
              if (eqFormer) personalInfo.equifax.formerName?.push(eqFormer);
            }
            
            // Extract Date of Birth
            if (labelText.includes('date of birth') || labelText.includes('birth')) {
              personalInfo.transunion.dateOfBirth = cleanText($($cells[1]).text());
              personalInfo.experian.dateOfBirth = cleanText($($cells[2]).text());
              personalInfo.equifax.dateOfBirth = cleanText($($cells[3]).text());
            }
            
            // Extract Current Address
            if (labelText.includes('current address')) {
              personalInfo.transunion.currentAddress = cleanText($($cells[1]).text());
              personalInfo.experian.currentAddress = cleanText($($cells[2]).text());
              personalInfo.equifax.currentAddress = cleanText($($cells[3]).text());
            }
            
            // Extract Previous Addresses
            if (labelText.includes('previous address')) {
              const tuPrevAddrs = splitMultipleAddresses($($cells[1]).text());
              const expPrevAddrs = splitMultipleAddresses($($cells[2]).text());
              const eqPrevAddrs = splitMultipleAddresses($($cells[3]).text());
              personalInfo.transunion.previousAddresses?.push(...tuPrevAddrs);
              personalInfo.experian.previousAddresses?.push(...expPrevAddrs);
              personalInfo.equifax.previousAddresses?.push(...eqPrevAddrs);
            }
            
            // Extract Employers
            if (labelText.includes('employer')) {
              const tuEmp = cleanText($($cells[1]).text());
              const expEmp = cleanText($($cells[2]).text());
              const eqEmp = cleanText($($cells[3]).text());
              if (tuEmp) personalInfo.transunion.employers?.push(tuEmp);
              if (expEmp) personalInfo.experian.employers?.push(expEmp);
              if (eqEmp) personalInfo.equifax.employers?.push(eqEmp);
            }
          }
        });
      });
    }
  });

  return personalInfo;
}

function extractSummaryFromTable(
  $: cheerio.CheerioAPI,
  $container: cheerio.Cheerio<AnyNode>,
  summary: BureauSummary
): void {
  const fieldMappings: Record<string, keyof BureauMetrics> = {
    'total accounts': 'totalAccounts',
    'open accounts': 'openAccounts',
    'closed accounts': 'closedAccounts',
    'delinquent': 'delinquent',
    'derogatory': 'derogatory',
    'collection': 'collection',
    'balances': 'balances',
    'payments': 'payments',
    'public records': 'publicRecords',
    'inquiries': 'inquiries',
  };

  $container.find(IIQ_SELECTORS.fourColumnTable).each((_, table) => {
    $(table).find('tr').each((_, row) => {
      const $cells = $(row).find('td');
      
      if ($cells.length >= 4) {
        const labelText = $($cells[0]).text().trim().toLowerCase();
        
        for (const [pattern, field] of Object.entries(fieldMappings)) {
          if (labelText.includes(pattern)) {
            // Balance and payment fields need to be converted to cents
            const isMoney = field === 'balances' || field === 'payments';
            const tuValue = parseNumericValue($($cells[1]).text(), isMoney);
            const expValue = parseNumericValue($($cells[2]).text(), isMoney);
            const eqValue = parseNumericValue($($cells[3]).text(), isMoney);
            
            summary.transunion[field] = tuValue as never;
            summary.experian[field] = expValue as never;
            summary.equifax[field] = eqValue as never;
            break;
          }
        }
      }
    });
  });
}

function extractIIQConsumerProfile($: cheerio.CheerioAPI): StandardizedConsumerProfile {
  const profile: StandardizedConsumerProfile = {
    names: [],
    addresses: [],
    employers: [],
  };

  // Find Personal Information section
  $(IIQ_SELECTORS.contentWrapper).each((_, wrapper) => {
    const $wrapper = $(wrapper);
    const headerText = $wrapper.find(IIQ_SELECTORS.fullReportHeader).text().toLowerCase();
    
    if (headerText.includes('personal information')) {
      $wrapper.find(IIQ_SELECTORS.fourColumnTable).each((_, table) => {
        $(table).find('tr').each((_, row) => {
          const $cells = $(row).find('td');
          
          if ($cells.length >= 4) {
            const labelText = $($cells[0]).text().trim().toLowerCase();
            
            // Extract names
            if (labelText === 'name:') {
              for (let i = 1; i <= 3; i++) {
                // Clean up the text - remove extra whitespace and &nbsp;
                const nameText = $($cells[i]).text()
                  .replace(/\u00A0/g, ' ')  // Replace &nbsp; with space
                  .replace(/\s+/g, ' ')      // Collapse multiple spaces
                  .trim();
                if (nameText && nameText !== '-') {
                  const nameParts = parseFullName(nameText);
                  if (nameParts.firstName) {
                    profile.names.push({
                      ...nameParts,
                      bureau: getBureauName(i),
                    });
                  }
                }
              }
            }
            
            // Extract addresses (current)
            if (labelText.includes('current address')) {
              for (let i = 1; i <= 3; i++) {
                const addressText = $($cells[i]).text().trim();
                if (addressText && addressText !== '-') {
                  const address = parseAddress(addressText);
                  if (address) {
                    profile.addresses.push({
                      ...address,
                      addressType: 'current',
                      bureau: getBureauName(i),
                    });
                  }
                }
              }
            }
            
            // Extract DOB
            if (labelText.includes('date of birth') || labelText.includes('birth')) {
              for (let i = 1; i <= 3; i++) {
                const dobText = $($cells[i]).text().trim();
                if (dobText && dobText !== '-' && !profile.dateOfBirth) {
                  // Try to parse various date formats
                  const dob = parseDate(dobText);
                  if (dob) {
                    profile.dateOfBirth = dob;
                    break;
                  }
                }
              }
            }
            
            // Extract employers
            if (labelText.includes('employer')) {
              for (let i = 1; i <= 3; i++) {
                const employerText = $($cells[i]).text().trim();
                if (employerText && employerText !== '-') {
                  profile.employers.push({
                    name: employerText,
                    bureau: getBureauName(i),
                  });
                }
              }
            }
          }
        });
      });
    }
  });

  return profile;
}

function extractIIQAccounts($: cheerio.CheerioAPI): {
  accounts: ParsedAccount[];
  derogatoryAccounts: DerogatoryAccount[];
  /** Each bureau account's worst late (days) from its payment history, kept for item typing when the grid has no Year row. */
  lateDaysByAccount: Map<ParsedAccount, number>;
} {
  const accounts: ParsedAccount[] = [];
  const derogatoryAccounts: DerogatoryAccount[] = [];
  const lateDaysByAccount = new Map<ParsedAccount, number>();
  // Each account table is its own tradeline: one creditor often has several accounts (two cards, many student loans).
  let tradelineIndex = 0;

  $(IIQ_SELECTORS.accountHistorySection).find('table.crPrint').each((_, accountTable) => {
    const $accountTable = $(accountTable);
    const accountSourceText = $accountTable.text();
    // Free text for per-bureau fallbacks: the 4-column tables and the grid are structured data, and their bureau
    // headers would make the last bureau's segment swallow the whole table.
    const $freeText = $accountTable.clone();
    $freeText.find('table.rpt_table4column').remove();
    $freeText.find(IIQ_SELECTORS.paymentHistoryTable).remove();
    const fallbackText = $freeText.text();

    let creditorName = '';
    $accountTable.find('div.sub_header').each((_, header) => {
      const headerText = $(header).text().trim();
      if (headerText && !headerText.toLowerCase().includes('account #')) creditorName = headerText;
    });
    if (!creditorName) creditorName = $accountTable.prev('div.sub_header').text().trim();
    if (!creditorName) return;

    const accountData: Record<Bureau, Record<string, string>> = { transunion: {}, experian: {}, equifax: {} };
    // Fields the table has a row for. A row is authoritative: a blank cell means that bureau has no value.
    const tableFields = new Set<string>();
    $accountTable.find('table.rpt_content_table.rpt_table4column tr').each((_, row) => {
      const $cells = $(row).find('td');
      if ($cells.length < 4) return;
      const field = accountFieldForLabel($($cells[0]).text().trim());
      if (!field) return;
      tableFields.add(field);
      BUREAUS.forEach(bureau => {
        const value = cellValue($($cells[BUREAU_COLUMNS[bureau]]).text());
        if (value) accountData[bureau][field] = value;
      });
    });

    const { grid, summary: paymentHistory } = extractPaymentHistoryRows($, $accountTable);
    const derogatoryByBureau = Object.fromEntries(
      BUREAUS.map(bureau => [bureau, Object.keys(accountData[bureau]).length > 0 && isBureauDerogatory(accountData[bureau], paymentHistory[bureau])]),
    ) as Record<Bureau, boolean>;
    const { creditorName: cleanCreditorName, originalCreditor: headerOriginalCreditor } = extractOriginalCreditor(creditorName);

    const bureauAccounts: Partial<Record<Bureau, ParsedAccount>> = {};
    const tradelineGroup = `identityiq-${tradelineIndex++}`;
    for (const bureau of BUREAUS) {
      const data = accountData[bureau];
      // A bureau column of blanks or dashes means the account is not on that bureau.
      if (Object.keys(data).length === 0) continue;
      const account = createParsedAccount(cleanCreditorName, data, bureau, accountSourceText);
      account.tradelineGroup = tradelineGroup;
      account.bureauEvidence = { [bureau]: buildBureauEvidence(data, accountSourceText) };
      if (grid?.[bureau]) account.paymentHistoryGrid = { [bureau]: grid[bureau] };
      // Older layouts print these as labelled text instead of table rows. Read the text only for a field the table
      // lacks, and only this bureau's segment of it, so one bureau's date never fills another bureau's blank cell.
      const segment = extractBureauSegment(fallbackText, bureau);
      const fromText = extractAccountFields(segment);
      if (!tableFields.has('dateOfFirstDelinquency')) {
        account.dateOfFirstDelinquency = extractBureauDateFromText(fallbackText, bureau, IDENTITYIQ_PATTERNS.dofd) ?? fromText.dateOfFirstDelinquency;
      }
      if (!tableFields.has('removalDate')) {
        account.bureauStatedRemovalDate = extractBureauFlexibleDateFromText(fallbackText, bureau, IDENTITYIQ_PATTERNS.removalDate) ?? fromText.bureauStatedRemovalDate;
      }
      const textOriginalCreditor = tableFields.has('originalCreditor') ? undefined : fromText.originalCreditor;
      const originalCreditor = cleanOriginalCreditorCell(data.originalCreditor) ?? headerOriginalCreditor ?? textOriginalCreditor;
      if (originalCreditor) {
        account.originalCreditor = originalCreditor;
        account.remarks = account.remarks ? `${account.remarks} | Original Creditor: ${originalCreditor}` : `Original Creditor: ${originalCreditor}`;
      }
      const dofd = parseDate(data.dateOfFirstDelinquency);
      if (dofd) account.dateOfFirstDelinquency = dofd;
      const removal = parseFlexibleDate(data.removalDate);
      if (removal) account.bureauStatedRemovalDate = removal;
      // The grid and statuses decide per bureau; a clean bureau must not inherit negativity from a raw status like "Unknown".
      // Recognised parsed statuses count too ("Unknown" does not, so isAccountNegative is not used).
      const recognisedNegative = account.accountStatus === 'collection' || account.accountStatus === 'charge_off'
        || /^(collection|charge_off|\d+_days_late)$/.test(account.paymentStatus ?? '');
      derogatoryByBureau[bureau] = derogatoryByBureau[bureau] || recognisedNegative;
      account.isNegative = derogatoryByBureau[bureau];
      lateDaysByAccount.set(account, paymentHistory[bureau].maxLateDays);
      bureauAccounts[bureau] = account;
      accounts.push(account);
    }

    if (BUREAUS.some(bureau => derogatoryByBureau[bureau])) {
      const bureauView = (bureau: Bureau) => ({
        accountNumber: accountData[bureau].accountNumber,
        accountStatus: accountData[bureau].accountStatus,
        accountDate: accountData[bureau].dateOpened,
        paymentStatus: accountData[bureau].paymentStatus,
        paymentHistory: paymentHistory[bureau],
        dateOfFirstDelinquency: bureauAccounts[bureau]?.dateOfFirstDelinquency,
        bureauStatedRemovalDate: bureauAccounts[bureau]?.bureauStatedRemovalDate,
        isDerogatory: derogatoryByBureau[bureau],
      });
      derogatoryAccounts.push({
        creditorName: cleanCreditorName,
        tradelineGroup,
        uniqueStatus: buildUniqueStatus(accountData),
        transunion: bureauView('transunion'),
        experian: bureauView('experian'),
        equifax: bureauView('equifax'),
      });
    }
  });

  return { accounts, derogatoryAccounts, lateDaysByAccount };
}

function cleanOriginalCreditorCell(value: string | undefined): string | undefined {
  const cleaned = value?.replace(/^\d+\s+/, '').trim();
  return cleaned || undefined;
}

function buildUniqueStatus(accountData: Record<Bureau, Record<string, string>>): string {
  return Array.from(new Set(BUREAUS.map(bureau => accountData[bureau].paymentStatus).filter(Boolean))).join(', ');
}

function buildBureauEvidence(data: Record<string, string>, sourceText?: string): NonNullable<ParsedAccount['bureauEvidence']>[keyof NonNullable<ParsedAccount['bureauEvidence']>] {
  return {
    accountNumber: data.accountNumber !== '-' ? data.accountNumber : undefined,
    accountType: data.accountType ? cleanText(data.accountType) : undefined,
    accountStatus: data.accountStatus ? cleanText(data.accountStatus) : undefined,
    balance: parseMoneyValue(data.balance),
    creditLimit: parseMoneyValue(data.creditLimit),
    highCredit: parseMoneyValue(data.highCredit),
    monthlyPayment: parseMoneyValue(data.monthlyPayment),
    pastDueAmount: parseMoneyValue(data.pastDue),
    paymentStatus: data.paymentStatus ? cleanText(data.paymentStatus) : undefined,
    dateOpened: parseDate(data.dateOpened),
    dateReported: parseDate(data.lastReported),
    sourceText,
  };
}

function createParsedAccount(
  creditorName: string,
  data: Record<string, string>,
  bureau: string,
  sourceText?: string
): ParsedAccount {
  const balance = parseMoneyValue(data.balance);
  const creditLimit = parseMoneyValue(data.creditLimit);
  const highCredit = parseMoneyValue(data.highCredit);
  
  let accountStatus = determineAccountStatus(data.accountStatus || '');
  let paymentStatus = determinePaymentStatus(data.paymentStatus || '');
  // IdentityIQ often prints "Installment" or "Revolving" as the type and "Collection" only in the detail row.
  const accountTypeLower = `${data.accountType || ''} ${data.accountTypeDetail || ''}`.toLowerCase();

  // Normalize collection/charge-off classification using both account type and payment status
  if (accountTypeLower.includes('collection')) {
    accountStatus = 'collection';
    // Many IdentityIQ collection tradelines report "Collection/Chargeoff" as the payment status
    if (!paymentStatus || paymentStatus === 'charge_off') {
      paymentStatus = 'collection';
    }
  }

  // If the status is generic derogatory/unknown, align it with the payment status signals
  if ((!accountStatus || accountStatus === 'derogatory') && paymentStatus) {
    if (paymentStatus === 'charge_off') {
      accountStatus = 'charge_off';
    } else if (paymentStatus === 'collection') {
      accountStatus = 'collection';
    }
  }
  
  const account: ParsedAccount = {
    creditorName: creditorName.substring(0, 100),
    accountNumber: data.accountNumber !== '-' ? data.accountNumber : undefined,
    accountType: data.accountType && data.accountType !== '-' 
      ? data.accountType 
      : accountTypeLower.includes('collection') ? 'collection' : 'other',
    accountStatus: accountStatus || 'unknown',
    balance,
    creditLimit,
    highCredit,
    monthlyPayment: parseMoneyValue(data.monthlyPayment),
    pastDueAmount: parseMoneyValue(data.pastDue),
    paymentStatus: paymentStatus || undefined,
    dateOpened: parseDate(data.dateOpened),
    dateReported: parseDate(data.lastReported),
    dateOfLastPayment: parseDate(data.lastPayment),
    dateOfLastActivity: parseDate(data.lastActive),
    remarks: data.comments ? cleanText(data.comments) : undefined,
    bureau,
    isNegative: false,
    riskLevel: 'low',
    sourceText,
  };

  // Calculate negative status and risk
  account.isNegative = isAccountNegative(account as unknown as Partial<StandardizedAccount>);
  account.riskLevel = calculateRiskLevel(account as unknown as Partial<StandardizedAccount>);

  return account;
}

function calculateCreditUtilization($: cheerio.CheerioAPI): BureauCreditUtilization {
  const createEmptyUtilization = (): CreditUtilization => ({
    balance: 0,
    limit: 0,
    percent: 0,
    rating: 'no_data',
  });

  const utilization: BureauCreditUtilization = {
    transunion: createEmptyUtilization(),
    experian: createEmptyUtilization(),
    equifax: createEmptyUtilization(),
    total: createEmptyUtilization(),
  };

  // Find all account tables and sum revolving accounts
  $(IIQ_SELECTORS.accountHistorySection).each((_, historyEl) => {
    const $history = $(historyEl);
    
    $history.find('table.crPrint.ng-scope, table.crPrint').each((_, accountTable) => {
      const $accountTable = $(accountTable);
      
      const accountData: Record<string, Record<string, string>> = {
        transunion: {},
        experian: {},
        equifax: {},
      };

      $accountTable.find('table.rpt_content_table.rpt_table4column').each((_, dataTable) => {
        $(dataTable).find('tr').each((_, row) => {
          const $cells = $(row).find('td');
          
          if ($cells.length >= 4) {
            const labelText = $($cells[0]).text().trim().toLowerCase();
            
            if (labelText.includes('account type') && !labelText.includes('detail')) {
              accountData.transunion.accountType = $($cells[1]).text().trim();
              accountData.experian.accountType = $($cells[2]).text().trim();
              accountData.equifax.accountType = $($cells[3]).text().trim();
            } else if (labelText.includes('account status')) {
              accountData.transunion.accountStatus = $($cells[1]).text().trim();
              accountData.experian.accountStatus = $($cells[2]).text().trim();
              accountData.equifax.accountStatus = $($cells[3]).text().trim();
            } else if (labelText === 'balance:') {
              accountData.transunion.balance = $($cells[1]).text().trim();
              accountData.experian.balance = $($cells[2]).text().trim();
              accountData.equifax.balance = $($cells[3]).text().trim();
            } else if (labelText.includes('credit limit')) {
              accountData.transunion.creditLimit = $($cells[1]).text().trim();
              accountData.experian.creditLimit = $($cells[2]).text().trim();
              accountData.equifax.creditLimit = $($cells[3]).text().trim();
            }
          }
        });
      });

      // Sum only revolving accounts that are open (matching PHP logic)
      for (const bureau of ['transunion', 'experian', 'equifax'] as const) {
        const data = accountData[bureau];
        const accountType = (data.accountType || '').toLowerCase();
        const accountStatus = (data.accountStatus || '').toLowerCase();
        
        if (accountType === 'revolving' && accountStatus === 'open') {
          const balance = parseMoneyValue(data.balance) || 0;
          const limit = parseMoneyValue(data.creditLimit) || 0;
          
          utilization[bureau].balance += balance;
          utilization[bureau].limit += limit;
        }
      }
    });
  });

  // Calculate percentages and ratings
  for (const bureau of ['transunion', 'experian', 'equifax'] as const) {
    if (utilization[bureau].limit > 0) {
      utilization[bureau].percent = Math.round(
        (utilization[bureau].balance / utilization[bureau].limit) * 100
      );
      utilization[bureau].rating = getUtilizationRating(utilization[bureau].percent);
    }
  }

  // Calculate total (average of all bureaus)
  const totalBalance = (utilization.transunion.balance + utilization.experian.balance + utilization.equifax.balance) / 3;
  const totalLimit = (utilization.transunion.limit + utilization.experian.limit + utilization.equifax.limit) / 3;
  
  utilization.total.balance = Math.round(totalBalance);
  utilization.total.limit = Math.round(totalLimit);
  
  if (totalLimit > 0) {
    utilization.total.percent = Math.round((totalBalance / totalLimit) * 100);
    utilization.total.rating = getUtilizationRating(utilization.total.percent);
  }

  return utilization;
}

function getUtilizationRating(percent: number): CreditUtilization['rating'] {
  if (percent >= 75) return 'very_poor';
  if (percent >= 50) return 'poor';
  if (percent >= 30) return 'fair';
  if (percent >= 10) return 'good';
  if (percent >= 0) return 'excellent';
  return 'no_data';
}

function extractPublicRecords($: cheerio.CheerioAPI): PublicRecord[] {
  const records: PublicRecord[] = [];

  const $publicRecordsSection = $(IIQ_SELECTORS.publicRecordsSection);
  
  if ($publicRecordsSection.length > 0) {
    $publicRecordsSection.find('table.rpt_content_table.rpt_table4column').each((_, table) => {
      let recordType = '';
      let recordStatus = '';
      let tuFiled = '';
      let expFiled = '';
      let eqFiled = '';
      
      $(table).find('tr').each((rowIdx, row) => {
        const $cells = $(row).find('td');
        
        if ($cells.length >= 4) {
          const _labelText = $($cells[0]).text().trim().toLowerCase();
          
          // Row 1 typically has the type
          if (rowIdx === 1) {
            recordType = $($cells[1]).text().trim() || $($cells[2]).text().trim() || $($cells[3]).text().trim();
          }
          // Row 2 has status
          if (rowIdx === 2) {
            recordStatus = $($cells[1]).text().trim() || $($cells[2]).text().trim() || $($cells[3]).text().trim();
          }
          // Row 3 has filing dates per bureau
          if (rowIdx === 3) {
            tuFiled = $($cells[1]).text().trim();
            expFiled = $($cells[2]).text().trim();
            eqFiled = $($cells[3]).text().trim();
          }
        }
      });

      if (recordType && recordType !== '-') {
        records.push({
          type: recordType,
          status: recordStatus,
          transunionFiled: tuFiled !== '-' ? tuFiled : undefined,
          experianFiled: expFiled !== '-' ? expFiled : undefined,
          equifaxFiled: eqFiled !== '-' ? eqFiled : undefined,
        });
      }
    });
  }

  return records;
}

function extractIIQInquiries($: cheerio.CheerioAPI): ParsedInquiry[] {
  const inquiries: ParsedInquiry[] = [];

  const $inquiriesSection = $(IIQ_SELECTORS.inquiriesSection);
  
  if ($inquiriesSection.length === 0) {
    // Find by section header
    $(IIQ_SELECTORS.contentWrapper).each((_, wrapper) => {
      const headerText = $(wrapper).find(IIQ_SELECTORS.fullReportHeader).text().toLowerCase();
      if (headerText.includes('inquiries')) {
        extractInquiriesFromTable($, $(wrapper), inquiries);
      }
    });
  } else {
    extractInquiriesFromTable($, $inquiriesSection.closest(IIQ_SELECTORS.contentWrapper), inquiries);
  }

  return inquiries;
}

function extractInquiriesFromTable(
  $: cheerio.CheerioAPI,
  $container: cheerio.Cheerio<AnyNode>,
  inquiries: ParsedInquiry[]
): void {
  // Inquiries table has columns: Business, Business Type, Date, Bureau
  $container.find(IIQ_SELECTORS.contactsTable + ', table.rpt_content_table').each((_, table) => {
    const $table = $(table);
    let isInquiryTable = false;
    
    // Check if this is the inquiry table by looking at headers
    $table.find('tr').first().find('th, td').each((_, cell) => {
      const text = $(cell).text().toLowerCase();
      if (text.includes('business') || text.includes('inquiry')) {
        isInquiryTable = true;
      }
    });
    
    if (!isInquiryTable) return;
    
    $table.find('tr').each((rowIdx, row) => {
      if (rowIdx === 0) return; // Skip header row
      
      const $cells = $(row).find('td');
      
      if ($cells.length >= 3) {
        const businessName = $($cells[0]).text().trim();
        const businessType = $($cells[1]).text().trim();
        const dateText = $($cells[2]).text().trim();
        const bureau = $cells.length >= 4 ? $($cells[3]).text().trim() : undefined;
        
        if (businessName && businessName !== '-') {
          inquiries.push({
            creditorName: businessName,
            inquiryDate: parseDate(dateText),
            bureau: bureau !== '-' ? bureau?.toLowerCase() : undefined,
            inquiryType: businessType !== '-' ? businessType : undefined,
          });
        }
      }
    });
  });
}

/**
 * Extract original creditor from creditor name strings like:
 * "ERC  (Original Creditor: 11 SPRINT)" → { creditor: "ERC", original: "SPRINT" }
 * "LVNV FUNDING (Original Creditor: 12 CREDIT ONE BANK N A)" → { creditor: "LVNV FUNDING", original: "CREDIT ONE BANK N A" }
 */
function extractOriginalCreditor(creditorName: string): { 
  creditorName: string; 
  originalCreditor: string | undefined 
} {
  if (!creditorName) {
    return { creditorName: '', originalCreditor: undefined };
  }

  // Pattern: "CREDITOR (Original Creditor: ORIGINAL)"
  const pattern = /^(.+?)\s*\(Original Creditor:\s*(.+?)\)\s*$/i;
  const match = creditorName.match(pattern);

  if (match) {
    const actualCreditor = match[1].trim();
    let originalCreditor = match[2].trim();

    // Remove leading numbers (e.g., "11 SPRINT" → "SPRINT", "12 CREDIT ONE" → "CREDIT ONE")
    originalCreditor = originalCreditor.replace(/^\d+\s+/, '');

    return {
      creditorName: actualCreditor,
      originalCreditor: originalCreditor || undefined,
    };
  }

  return {
    creditorName,
    originalCreditor: undefined,
  };
}

/**
 * One negative item per bureau that reports a tradeline as derogatory. Built from the per-bureau accounts alone,
 * so a tradeline is never emitted twice and an account clean on a bureau never becomes an item there.
 */
function buildNegativeItems(accounts: ParsedAccount[], lateDaysByAccount: Map<ParsedAccount, number>): ParsedNegativeItem[] {
  const negativeItems: ParsedNegativeItem[] = [];
  const added = new Set<string>();

  for (const account of accounts) {
    if (!account.isNegative) continue;
    const key = `${account.tradelineGroup ?? `${account.creditorName.toLowerCase()}|${account.accountNumber ?? ''}`}|${account.bureau ?? ''}`;
    if (added.has(key)) continue;
    added.add(key);

    const status = (account.accountStatus || '').toLowerCase();
    const payment = (account.paymentStatus || '').toLowerCase();
    const grid = account.bureau ? account.paymentHistoryGrid?.[account.bureau as Bureau] : undefined;
    const gridCodes = Object.values(grid ?? {});
    const hasLateMonth = gridCodes.some(code => ['30', '60', '90', '120', '150', '180'].includes(code));

    let itemType = 'derogatory';
    if (status === 'collection' || payment === 'collection' || (account.accountType || '').toLowerCase().includes('collection')) itemType = 'collection';
    else if (status === 'charge_off' || payment === 'charge_off') itemType = 'charge_off';
    else if (payment.includes('late') || hasLateMonth || (lateDaysByAccount.get(account) ?? 0) >= 30) itemType = 'late_payment';

    const severe = itemType === 'collection' || itemType === 'charge_off' || (lateDaysByAccount.get(account) ?? 0) >= 90 || /^(90|120|150|180)_days_late$/.test(payment) || gridCodes.some(code => ['90', '120', '150', '180', 'CO', 'COL'].includes(code));
    negativeItems.push({
      itemType,
      creditorName: account.creditorName,
      originalCreditor: account.originalCreditor,
      accountNumber: account.accountNumber,
      amount: account.balance,
      bureau: account.bureau,
      tradelineGroup: account.tradelineGroup,
      dateReported: account.dateReported,
      dateOfLastActivity: account.dateOfLastActivity,
      dateOfFirstDelinquency: account.dateOfFirstDelinquency,
      bureauStatedRemovalDate: account.bureauStatedRemovalDate,
      riskSeverity: severe ? 'high' : 'medium',
    });
  }

  return negativeItems;
}

function buildPersonalInfoDisputes(
  personalInfo: BureauPersonalInfo
): PersonalInfoDisputeItem[] {
  const items: PersonalInfoDisputeItem[] = [];

  const add = (
    bureau: 'transunion' | 'experian' | 'equifax',
    type: PersonalInfoDisputeType,
    value?: string
  ) => {
    const v = value?.trim();
    if (!v || v === '-' || v === '') return;
    items.push({ type, bureau, value: v });
  };

  const addMany = (
    bureau: 'transunion' | 'experian' | 'equifax',
    type: PersonalInfoDisputeType,
    values?: string[]
  ) => {
    (values || []).forEach(v => add(bureau, type, v));
  };

  for (const bureau of ['transunion', 'experian', 'equifax'] as const) {
    const info = personalInfo[bureau];
    add(bureau, 'name', info.name);
    add(bureau, 'date_of_birth', info.dateOfBirth);
    add(bureau, 'current_address', info.currentAddress);
    addMany(bureau, 'also_known_as', info.alsoKnownAs);
    addMany(bureau, 'former_name', info.formerName);
    addMany(bureau, 'previous_address', info.previousAddresses);
    addMany(bureau, 'employer', info.employers);
  }

  return items;
}

// FCRA allows inquiries to be reported for 2 years
const INQUIRY_FCRA_LIMIT_MS = 1000 * 60 * 60 * 24 * 365 * 2; // 2 years in milliseconds

export function buildInquiryDisputes(inquiries: ParsedInquiry[]): InquiryDisputeItem[] {
  const items: InquiryDisputeItem[] = [];
  const now = Date.now();

  for (const inq of inquiries) {
    if (!inq.creditorName) continue;

    let isPastFcraLimit = false;
    let daysSinceInquiry: number | undefined;

    if (inq.inquiryDate) {
      const inquiryTime = inq.inquiryDate.getTime();
      if (!Number.isNaN(inquiryTime)) {
        const timeSinceInquiry = now - inquiryTime;
        daysSinceInquiry = Math.floor(timeSinceInquiry / (1000 * 60 * 60 * 24));
        isPastFcraLimit = timeSinceInquiry > INQUIRY_FCRA_LIMIT_MS;
      }
    }

    // Normalize bureau name
    let bureau: 'transunion' | 'experian' | 'equifax' | undefined;
    if (inq.bureau) {
      const bureauLower = inq.bureau.toLowerCase();
      if (bureauLower.includes('transunion') || bureauLower === 'tu' || bureauLower === 'tuc') {
        bureau = 'transunion';
      } else if (bureauLower.includes('experian') || bureauLower === 'exp') {
        bureau = 'experian';
      } else if (bureauLower.includes('equifax') || bureauLower === 'eq' || bureauLower === 'eqf') {
        bureau = 'equifax';
      }
    }

    items.push({
      type: 'inquiry',
      creditorName: inq.creditorName,
      bureau,
      inquiryDate: inq.inquiryDate,
      inquiryType: inq.inquiryType,
      isPastFcraLimit,
      daysSinceInquiry,
    });
  }

  return items;
}

function calculateIIQSummary(
  accounts: ParsedAccount[],
  bureauSummary: BureauSummary
): ParsedCreditData['summary'] {
  // Use bureau summary data if available
  if (bureauSummary.transunion.totalAccounts > 0) {
    // Average across bureaus
    const totalAccounts = Math.round(
      (bureauSummary.transunion.totalAccounts +
        bureauSummary.experian.totalAccounts +
        bureauSummary.equifax.totalAccounts) / 3
    );
    const openAccounts = Math.round(
      (bureauSummary.transunion.openAccounts +
        bureauSummary.experian.openAccounts +
        bureauSummary.equifax.openAccounts) / 3
    );
    const closedAccounts = Math.round(
      (bureauSummary.transunion.closedAccounts +
        bureauSummary.experian.closedAccounts +
        bureauSummary.equifax.closedAccounts) / 3
    );
    const totalDebt = Math.round(
      (bureauSummary.transunion.balances +
        bureauSummary.experian.balances +
        bureauSummary.equifax.balances) / 3
    );

    return {
      totalAccounts,
      openAccounts,
      closedAccounts,
      totalDebt,
      totalCreditLimit: 0,
      utilizationPercent: 0,
    };
  }

  // Fallback to calculating from accounts
  const uniqueAccounts = new Map<string, ParsedAccount>();
  for (const account of accounts) {
    // One tradeline is several per-bureau rows; different accounts at one creditor are separate tradelines.
    const key = account.tradelineGroup ?? `${account.creditorName.toLowerCase()}|${account.accountNumber ?? ''}`;
    if (!uniqueAccounts.has(key)) {
      uniqueAccounts.set(key, account);
    }
  }

  const uniqueAccountList = Array.from(uniqueAccounts.values());
  const openAccountsList = uniqueAccountList.filter(a => a.accountStatus === 'open');
  const closedAccountsList = uniqueAccountList.filter(a => a.accountStatus === 'closed');

  let totalDebt = 0;
  let totalCreditLimit = 0;

  for (const account of uniqueAccountList) {
    if (account.balance) totalDebt += account.balance;
    if (account.creditLimit) totalCreditLimit += account.creditLimit;
  }

  const utilizationPercent = totalCreditLimit > 0
    ? Math.round((totalDebt / totalCreditLimit) * 100)
    : 0;

  return {
    totalAccounts: uniqueAccountList.length,
    openAccounts: openAccountsList.length,
    closedAccounts: closedAccountsList.length,
    totalDebt,
    totalCreditLimit,
    utilizationPercent,
  };
}

// Helper functions
function parseScore(text: string): number | undefined {
  const match = text.trim().match(/(\d{3})/);
  if (match) {
    const score = parseInt(match[1]);
    if (score >= 300 && score <= 850) {
      return score;
    }
  }
  return undefined;
}

function parseNumericValue(text: string, convertToCents: boolean = false): number {
  const cleaned = text.replace(/[$,]/g, '').trim();
  const parsed = parseFloat(cleaned);
  if (isNaN(parsed)) return 0;
  // Convert to cents for monetary values to match system convention
  return convertToCents ? Math.round(parsed * 100) : Math.round(parsed * 100) / 100;
}

function parseMoneyValue(value: string | undefined | null): number | undefined {
  if (!value || value === '-') return undefined;
  const cleaned = value.replace(/[$,]/g, '').trim();
  const parsed = parseFloat(cleaned);
  if (isNaN(parsed)) return undefined;
  return Math.round(parsed * 100);
}

function parseDate(dateStr: string | undefined | null): Date | undefined {
  if (!dateStr || dateStr === '-') return undefined;
  const cleaned = dateStr.replace(/\s+/g, ' ').trim();
  const embeddedDateMatch = cleaned.match(/(\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4})/);
  if (embeddedDateMatch) {
    return parseReportDate(embeddedDateMatch[1]);
  }
  return parseYearDate(cleaned) || parseReportDate(cleaned);
}

function parseFlexibleDate(dateStr: string | undefined | null): Date | undefined {
  if (!dateStr || dateStr === '-') return undefined;
  const trimmed = dateStr.trim();

  // Validating parsers: an impossible day such as 02/30/2030 is no date, not a rolled-over one.
  if (/^\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4}$/.test(trimmed)) return parseMonthDayYearDate(trimmed);

  if (/^\d{1,2}[\/\-]\d{4}$/.test(trimmed)) {
    return parseMonthYearDate(trimmed);
  }

  return parseDate(trimmed);
}

function extractBureauSegment(text: string, bureau: 'transunion' | 'experian' | 'equifax'): string {
  const normalized = text.replace(/\s+/g, ' ');
  const labels = BUREAU_LABELS[bureau];
  const allLabels = Object.values(BUREAU_LABELS).flat();

  let startIndex = -1;
  let matchedLabel = '';

  for (const label of labels) {
    const match = new RegExp(`\\b${label}\\b`, 'i').exec(normalized);
    if (match) {
      startIndex = match.index;
      matchedLabel = match[0];
      break;
    }
  }

  // Only positively identified bureau text counts: with no label found there is no segment, never the whole block.
  if (startIndex === -1) {
    return '';
  }

  const afterLabel = normalized.slice(startIndex + matchedLabel.length);
  let endIndex = afterLabel.length;

  for (const label of allLabels) {
    if (labels.includes(label)) continue;
    const match = new RegExp(`\\b${label}\\b`, 'i').exec(afterLabel);
    if (match && match.index < endIndex) {
      endIndex = match.index;
    }
  }

  return afterLabel.slice(0, endIndex);
}

function extractBureauDateFromText(
  text: string,
  bureau: 'transunion' | 'experian' | 'equifax',
  pattern: RegExp,
): Date | undefined {
  return parseDate(extractBureauSegment(text, bureau).match(pattern)?.[1]);
}

function extractBureauFlexibleDateFromText(
  text: string,
  bureau: 'transunion' | 'experian' | 'equifax',
  pattern: RegExp,
): Date | undefined {
  return parseFlexibleDate(extractBureauSegment(text, bureau).match(pattern)?.[1]);
}

function cleanText(text: string): string | undefined {
  const cleaned = text
    .replace(/\u00A0/g, ' ')  // Replace &nbsp;
    .replace(/\s+/g, ' ')      // Collapse whitespace
    .replace(/\s*-\s*$/, '')   // Remove trailing dash (empty column indicator)
    .trim();
  return cleaned && cleaned !== '-' ? cleaned : undefined;
}

function splitMultipleAddresses(text: string): string[] {
  // Clean the text first
  const cleaned = text
    .replace(/\u00A0/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s*-\s*$/, '')
    .trim();
  
  if (!cleaned || cleaned === '-') return [];
  
  // Split on pattern: date followed by start of new address (street number)
  // Pattern: MM/YYYY followed by a number (start of next address)
  const addresses: string[] = [];
  const splitPattern = /(\d{2}\/\d{4})\s+(\d+\s)/g;
  
  let lastIndex = 0;
  let match;
  
  while ((match = splitPattern.exec(cleaned)) !== null) {
    // Include the date with the previous address
    const address = cleaned.substring(lastIndex, match.index + match[1].length).trim();
    if (address) addresses.push(address);
    lastIndex = match.index + match[1].length + 1; // Start after the date and space
  }
  
  // Add the remaining text as the last address
  const remaining = cleaned.substring(lastIndex).trim();
  if (remaining) addresses.push(remaining);
  
  // If no splits occurred, return the whole thing as one address
  if (addresses.length === 0 && cleaned) {
    addresses.push(cleaned);
  }
  
  return addresses;
}

function parseFullName(fullName: string): {
  firstName: string;
  middleName?: string;
  lastName: string;
  suffix?: string;
} {
  // Filter out empty strings and standalone dashes/placeholders
  const parts = fullName.trim().split(/\s+/).filter(p => p && p !== '-' && p !== '—');
  
  if (parts.length === 0) return { firstName: '', lastName: '' };
  if (parts.length === 1) return { firstName: parts[0], lastName: '' };
  if (parts.length === 2) return { firstName: parts[0], lastName: parts[1] };

  const suffixes = ['JR', 'SR', 'II', 'III', 'IV'];
  let suffix: string | undefined;
  let lastName = parts[parts.length - 1];

  if (suffixes.includes(lastName.toUpperCase().replace(/\./g, ''))) {
    suffix = lastName;
    lastName = parts[parts.length - 2];
    return {
      firstName: parts[0],
      middleName: parts.length > 3 ? parts.slice(1, -2).join(' ') : undefined,
      lastName,
      suffix,
    };
  }

  return {
    firstName: parts[0],
    middleName: parts.length > 2 ? parts.slice(1, -1).join(' ') : undefined,
    lastName,
  };
}

function parseAddress(addressText: string): {
  street: string;
  city: string;
  state: string;
  zipCode: string;
} | null {
  // IIQ format: "Street\nCity, ST\nZip"
  const lines = addressText.split(/\n|<br\s*\/?>/i).map(l => l.trim()).filter(Boolean);
  
  if (lines.length >= 2) {
    const street = lines[0];
    const cityStateLine = lines[1];
    const zipLine = lines[2] || '';
    
    // Parse "City, ST" or "City, ST Zip"
    const cityStateMatch = cityStateLine.match(/([^,]+),\s*([A-Z]{2})/i);
    if (cityStateMatch) {
      const zipMatch = zipLine.match(/(\d{5}(?:-\d{4})?)/);
      return {
        street,
        city: cityStateMatch[1].trim(),
        state: cityStateMatch[2].toUpperCase(),
        zipCode: zipMatch ? zipMatch[1] : '',
      };
    }
  }
  
  // Fallback: single line format "Street, City, ST ZIP"
  const match = addressText.match(/(.+?),\s*(.+?),\s*([A-Z]{2})\s*(\d{5}(?:-\d{4})?)/i);
  if (match) {
    return {
      street: match[1].trim(),
      city: match[2].trim(),
      state: match[3].toUpperCase(),
      zipCode: match[4],
    };
  }
  
  return null;
}

function getBureauName(columnIndex: number): 'transunion' | 'experian' | 'equifax' {
  if (columnIndex === 1) return 'transunion';
  if (columnIndex === 2) return 'experian';
  return 'equifax';
}

function determineAccountStatus(text: string): string | undefined {
  const cleaned = text.trim();
  if (!cleaned || cleaned === '-') return undefined;
  
  const lower = cleaned.toLowerCase();
  // "Closed - Charge Off" and "Closed - Collection" are charge-offs and collections, not plain closed accounts.
  if ((lower.includes('charge') && lower.includes('off')) || lower.includes('chargeoff')) return 'charge_off';
  if (lower.includes('collection')) return 'collection';
  if (lower.includes('closed')) return 'closed';
  if (lower.includes('derogatory')) return 'derogatory';
  if (lower.includes('paid')) return 'paid';
  if (lower.includes('transferred')) return 'transferred';
  if (lower.includes('open')) return 'open';
  return 'unknown';
}

function determinePaymentStatus(text: string): string | undefined {
  const cleaned = text.trim();
  if (!cleaned || cleaned === '-') return undefined;

  const lower = cleaned.toLowerCase();
  // Normalize charge-off ahead of collection when both terms appear (e.g., "Collection/Chargeoff")
  if ((lower.includes('charge') && lower.includes('off')) || lower.includes('chargeoff')) return 'charge_off';
  if (lower.includes('collection')) return 'collection';
  if (lower.includes('180') && lower.includes('late')) return '180_days_late';
  if (lower.includes('150') && lower.includes('late')) return '150_days_late';
  if (lower.includes('120') && lower.includes('late')) return '120_days_late';
  if (lower.includes('90') && lower.includes('late')) return '90_days_late';
  if (lower.includes('60') && lower.includes('late')) return '60_days_late';
  if (lower.includes('30') && lower.includes('late')) return '30_days_late';
  if (lower.includes('current') || lower.includes('pays as agreed') || lower.includes('ok')) return 'current';
  return cleaned;
}
