import { describe, expect, it } from 'vitest';
import { detectCreditReportSource, detectHtmlSource, detectPdfSource, isConfidentAnnualDisclosure } from '@/lib/parsers/detect-source';

describe('weighted source choice', () => {
  it('picks the provider-specific source over several generic bureau marks', () => {
    const html = '<html><body>SmartCredit · transunion.com · TransUnion Credit Report · TransUnion Member · TrueVision · VantageScore 3.0</body></html>';
    for (const detect of [detectCreditReportSource, detectHtmlSource]) {
      expect(detect(html).source).toBe('smartcredit');
    }
    expect(detectHtmlSource(html).confidence).toBe('medium');
  });

  it('names AnnualCreditReport for an Experian-direct disclosure that cites annualcreditreport.com', () => {
    const text = 'Visit annualcreditreport.com · experian.com · Experian Credit Report · Experian Member · FICO Score 8 · Potentially Negative Information';
    for (const detect of [detectCreditReportSource, detectPdfSource]) {
      expect(detect(text).source).toBe('annualcreditreport');
    }
  });

  it('still names the bureau, at low confidence, when only generic marks are present', () => {
    expect(detectCreditReportSource('experian.com · Experian Member · FICO Score 8')).toMatchObject({ source: 'experian', confidence: 'low' });
  });

  it('breaks a tie between provider-specific sources by total weight', () => {
    const result = detectCreditReportSource('SmartCredit and IdentityIQ · class="sc-x"');
    expect(result.source).toBe('smartcredit');
  });
});

describe('detector patterns stay linear on adversarial input', () => {
  const MB = 1024 * 1024;
  const repeat = (unit: string) => unit.repeat(Math.ceil(MB / unit.length));
  const inputs: Array<[string, string]> = [
    ['FICO Score ', repeat('FICO Score ')],
    ['VantageScore ', repeat('VantageScore ')],
    ['<meta', repeat('<meta')],
    ['href="', repeat('href="')],
    ['src="', repeat('src="')],
    ['<meta identityiq-less', repeat('<meta name="x" ')],
  ];
  const detectors = { detectCreditReportSource, detectHtmlSource, detectPdfSource };

  for (const [name, input] of inputs) {
    for (const [detectorName, detect] of Object.entries(detectors)) {
      it(`${detectorName} finishes in under 3s on repeated ${name}`, () => {
        const started = performance.now();
        detect(input);
        expect(performance.now() - started).toBeLessThan(3000);
      });
    }
  }
});

describe('annual report boilerplate', () => {
  it('does not let the "Free Annual Credit Report" legal line beat a provider mark', async () => {
    const { detectHtmlSource } = await import('@/lib/parsers/detect-source');
    expect(detectHtmlSource('<div>IdentityIQ</div><p>Get your Free Annual Credit Report at annualcreditreport.com</p>').source).toBe('identityiq');
  });
});

describe('isConfidentAnnualDisclosure', () => {
  const legalLine = 'Get your Free Annual Credit Report at annualcreditreport.com';

  it('accepts an AnnualCreditReport file with no other provider mark', () => {
    expect(isConfidentAnnualDisclosure(detectHtmlSource(`<html><body>AnnualCreditReport.com ${legalLine} · Experian Credit Report</body></html>`))).toBe(true);
  });

  it('rejects a Privacy Guard report that only carries the annualcreditreport.com legal line', () => {
    const detection = detectHtmlSource(`<html><body>PrivacyGuard Member Report · ${legalLine}</body></html>`);
    expect(isConfidentAnnualDisclosure(detection)).toBe(false);
  });

  it('rejects a low-confidence detection and any other source', () => {
    expect(isConfidentAnnualDisclosure(detectHtmlSource('<div>Free Annual Credit Report</div>'))).toBe(false);
    expect(isConfidentAnnualDisclosure(detectHtmlSource('<div>Your IdentityIQ Report</div>'))).toBe(false);
    expect(isConfidentAnnualDisclosure(undefined)).toBe(false);
    expect(isConfidentAnnualDisclosure({ source: 'annualcreditreport', confidence: 'medium', signatures: [] })).toBe(false);
  });
});
