import { describe, expect, it } from 'vitest';
import { detectBureau, detectCreditReportSource, detectHtmlSource, detectPdfSource, hasDedicatedParser } from '@/lib/parsers/detect-source';

describe('detect-source', () => {
  it('does not classify single-bureau text as combined from EX/EQ/TU abbreviations alone', () => {
    const content = 'Experian Credit Report\nAccount reviewed by EX team\ninternal code TU-123';
    expect(detectBureau(content)).toBe('experian');
  });

  it('requires full bureau evidence before returning combined', () => {
    const content = 'TransUnion Credit Report\nExperian Credit Report\nSummary for both bureaus';
    expect(detectBureau(content)).toBe('combined');
  });

  it('detects supported sources consistently across entry points', () => {
    const identityIq = 'Your IdentityIQ Report <div class="iq-report">IdentityIQ.com</div>';
    expect(detectCreditReportSource(identityIq).source).toBe('identityiq');
    expect(detectHtmlSource(identityIq).source).toBe('identityiq');

    const smartCredit = 'Powered by SmartCredit\nSmartCredit Report';
    expect(detectPdfSource(smartCredit).source).toBe('smartcredit');
  });

  it('weights a provider-specific mark over generic bureau URLs and score labels', () => {
    const content = 'Your IdentityIQ Report · experian.com · transunion.com · equifax.com · FICO Score 8 · VantageScore 3.0 · TrueVision';
    expect(detectCreditReportSource(content)).toMatchObject({ source: 'identityiq', confidence: 'high' });
  });

  it('keeps generic bureau marks alone at low confidence so the report needs review', () => {
    const result = detectCreditReportSource('Experian Credit Report · experian.com · FICO Score 8 · Potentially Negative Information');
    expect(result.source).toBe('experian');
    expect(result.confidence).toBe('low');
  });

  it('counts HTML meta and PDF header marks toward source and confidence', () => {
    expect(detectHtmlSource('<meta name="generator" content="smartcredit"><div>report</div>')).toMatchObject({ source: 'smartcredit', confidence: 'high' });
    expect(detectCreditReportSource('Provided by IdentityIQ').confidence).toBe('medium');
    expect(detectPdfSource('Provided by IdentityIQ').confidence).toBe('high');
  });

  it('does not read ordinary phrases as a provider', () => {
    expect(detectCreditReportSource('Make smart credit decisions. Your identity is protected.').source).toBe('unknown');
  });

  it('names only IdentityIQ and SmartCredit as having dedicated parsers', () => {
    expect(['identityiq', 'smartcredit', 'privacyguard', 'experian', 'unknown', undefined].map(hasDedicatedParser)).toEqual([true, true, false, false, false, false]);
  });
});
