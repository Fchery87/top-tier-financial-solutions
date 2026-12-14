import { describe, expect, it } from 'vitest';
import { generateAuditReportHTML, type AuditReportData } from '@/lib/audit-report';
import { generateCreditAnalysisReportHTML, type CreditAnalysisReportData } from '@/lib/credit-analysis-report';

const XSS = '<img src=x onerror=alert(1)>';
const SCRIPT = '"><script>alert(1)</script>';

function auditData(overrides: Partial<AuditReportData> = {}): AuditReportData {
  return {
    client: { name: XSS, email: SCRIPT, phone: '<svg/onload=alert(1)>' },
    scores: { transunion: 600, experian: 610, equifax: 620 },
    negativeItems: [{ itemType: XSS, creditorName: XSS, amount: 100, riskSeverity: SCRIPT, recommendedAction: XSS, bureau: XSS }],
    accounts: [],
    summary: { totalAccounts: 1, openAccounts: 1, totalDebt: 0, totalCreditLimit: 0, utilizationPercent: 1, derogatoryCount: 0, collectionsCount: 0, latePaymentCount: 0 },
    recommendations: [XSS],
    generatedAt: new Date('2026-12-01T00:00:00Z'),
    companyInfo: { name: XSS, phone: SCRIPT, email: SCRIPT, website: SCRIPT },
    fcraComplianceItems: [{ itemType: XSS, creditorName: XSS, fcraExpirationDate: null, daysUntilExpiration: 10, isPastLimit: true, reportingLimitYears: 7, bureau: XSS, notes: XSS }],
    bureauDiscrepancies: [{ discrepancyType: XSS, field: XSS, creditorName: XSS, valueTransunion: XSS, valueExperian: XSS, valueEquifax: XSS, severity: 'high', disputeRecommendation: XSS }],
    ...overrides,
  };
}

describe('generateAuditReportHTML', () => {
  it('HTML-escapes every dynamic field', () => {
    const html = generateAuditReportHTML(auditData());
    expect(html).not.toContain(XSS);
    expect(html).not.toContain('<script>alert(1)');
    expect(html).not.toContain('<svg/onload');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('&lt;svg/onload=alert(1)&gt;');
  });

  it('renders a decrypted phone number', () => {
    expect(generateAuditReportHTML(auditData({ client: { name: 'Jo', email: 'jo@example.com', phone: '(555) 010-0000' } }))).toContain('(555) 010-0000');
  });
});

describe('generateCreditAnalysisReportHTML', () => {
  it('HTML-escapes client, company, tradeline, record and inquiry fields', () => {
    const metrics = { creditScore: 600, lenderRank: XSS, totalAccounts: 1, openAccounts: 1, closedAccounts: 0, delinquent: 0, derogatory: 0, collection: 0, balances: 0, payments: 0, publicRecords: 0, inquiries: 0 };
    const util = { balance: 0, limit: 0, percent: 0, rating: 'no_data' as const };
    const personal = { name: XSS, dateOfBirth: XSS, currentAddress: XSS, previousAddresses: [XSS], employers: [XSS], alsoKnownAs: [XSS] };
    const bureau = { transunion: { ...metrics }, experian: { ...metrics }, equifax: { ...metrics } };
    const data = {
      client: { firstName: XSS, lastName: SCRIPT, email: SCRIPT, phone: XSS },
      reportDate: '2026-12-01T00:00:00Z',
      bureauSummary: bureau,
      bureauPersonalInfo: { transunion: personal, experian: personal, equifax: personal },
      creditUtilization: { transunion: util, experian: util, equifax: util, total: util },
      derogatoryAccounts: [{ creditorName: XSS, uniqueStatus: XSS, transunion: { accountDate: XSS }, experian: { accountDate: XSS }, equifax: { accountDate: XSS } }],
      publicRecords: [{ type: XSS, status: XSS, transunionFiled: XSS, experianFiled: XSS, equifaxFiled: XSS }],
      inquiries: [{ creditorName: XSS, inquiryType: XSS, bureau: XSS }],
      companyInfo: { name: XSS, address: XSS, city: XSS, state: XSS, zip: XSS, email: SCRIPT, phone: XSS, officePhone: XSS, fax: XSS, website: SCRIPT, preparedBy: XSS },
    } as unknown as CreditAnalysisReportData;

    const html = generateCreditAnalysisReportHTML(data);
    expect(html).not.toContain(XSS);
    expect(html).not.toContain('<script>alert(1)');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });

  it('neutralises numeric bureau metrics that arrive as markup strings', () => {
    const bad = '<script>alert(1)</script>';
    const metrics = { creditScore: bad, lenderRank: bad, totalAccounts: bad, openAccounts: bad, closedAccounts: bad, delinquent: bad, derogatory: bad, collection: bad, balances: bad, payments: bad, publicRecords: bad, inquiries: bad };
    const util = { balance: bad, limit: bad, percent: bad, rating: 'no_data' };
    const data = {
      client: { firstName: 'A', lastName: 'B', email: 'a@b.c' },
      reportDate: '2026-12-01T00:00:00Z',
      bureauSummary: { transunion: metrics, experian: metrics, equifax: metrics },
      creditUtilization: { transunion: util, experian: util, equifax: util, total: util },
      derogatoryAccounts: [], publicRecords: [], inquiries: [],
      companyInfo: {},
    } as unknown as CreditAnalysisReportData;
    expect(generateCreditAnalysisReportHTML(data)).not.toContain('<script>alert(1)');
  });
});

describe('audit report escaping details', () => {
  it('escapes derived text exactly once', () => {
    const html = generateAuditReportHTML(auditData({
      client: { name: 'Jo', email: 'jo@example.com' },
      negativeItems: [{ itemType: 'collection', creditorName: "A&B 'Co'", amount: 1, riskSeverity: "hi&'", recommendedAction: null, bureau: null }],
      companyInfo: { name: 'Top Tier', phone: '1', email: 'a@b.c' },
      fcraComplianceItems: undefined,
      bureauDiscrepancies: [{ discrepancyType: "a&b'c", field: null, creditorName: null, valueTransunion: null, valueExperian: null, valueEquifax: null, severity: 'high', disputeRecommendation: null }],
      recommendations: [],
    }));
    expect(html).toContain('A&amp;B &#39;Co&#39;');
    expect(html).toContain('badge-hi&amp;&#39;');
    expect(html).toContain('A&amp;b&#39;c differs across bureaus');
    expect(html).not.toContain('&amp;amp;');
    expect(html).not.toContain('&amp;#39;');
  });

  it('neutralises numeric fields that arrive as markup strings', () => {
    const bad = '<script>alert(1)</script>' as unknown as number;
    const html = generateAuditReportHTML(auditData({
      client: { name: 'Jo', email: 'jo@example.com' },
      scores: { transunion: bad, experian: bad, equifax: bad },
      summary: { totalAccounts: bad, openAccounts: bad, totalDebt: bad, totalCreditLimit: bad, utilizationPercent: bad, derogatoryCount: bad, collectionsCount: bad, latePaymentCount: bad },
      fcraComplianceItems: [{ itemType: 'x', creditorName: 'c', fcraExpirationDate: null, daysUntilExpiration: bad, isPastLimit: true, reportingLimitYears: bad, bureau: null, notes: null }],
    }));
    expect(html).not.toContain('<script>alert(1)');
  });
});
