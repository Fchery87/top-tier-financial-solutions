// Credit report source detection - identifies which monitoring service generated the file

export type CreditReportSource = 
  | 'identityiq'
  | 'smartcredit'
  | 'privacyguard'
  | 'myscoreiq'
  | 'creditkarma'
  | 'annualcreditreport'
  | 'experian'
  | 'transunion'
  | 'equifax'
  | 'unknown';

/** Sources with dedicated, tested parsers (HTML and PDF). A report from any other source needs staff review. */
export const DEDICATED_PARSER_SOURCES: readonly CreditReportSource[] = ['identityiq', 'smartcredit'];

export function hasDedicatedParser(source: string | undefined): boolean {
  return DEDICATED_PARSER_SOURCES.includes(source as CreditReportSource);
}

export interface SourceDetectionResult {
  source: CreditReportSource;
  confidence: 'high' | 'medium' | 'low';
  detectedBureau?: 'transunion' | 'experian' | 'equifax' | 'combined';
  signatures: string[];
  /** Sources with at least one provider-specific (weight above generic) mark. */
  specificSources?: CreditReportSource[];
}

// Signature patterns for each source, with a weight. Provider-specific marks (a provider's own name
// or domain) weigh 3; loose phrases weigh less; generic bureau URLs, product names and score labels,
// which any report can mention, weigh 1. Confidence comes from the winning source's total weight.
type Signature = [RegExp, number];
const STRONG = 3;
const LOOSE = 2;
const GENERIC = 1;

const SOURCE_SIGNATURES: Record<CreditReportSource, Signature[]> = {
  identityiq: [
    [/identityiq/i, STRONG],
    [/identity\s+iq/i, LOOSE],
    [/\bidiq\b/i, LOOSE],
    [/class="?iq-/i, GENERIC],
    [/id="?iq-/i, GENERIC],
    [/data-iq-/i, GENERIC],
    [/IdentityIQ\.com/i, STRONG],
    [/Your\s+IdentityIQ\s+Report/i, STRONG],
  ],
  smartcredit: [
    [/smartcredit/i, STRONG],
    [/smart\s+credit\s+report/i, LOOSE],
    [/class="?sc-/i, GENERIC],
    [/smartcredit\.com/i, STRONG],
    [/SmartCredit\s+Report/i, STRONG],
    [/data-smartcredit/i, STRONG],
  ],
  privacyguard: [
    [/privacyguard/i, STRONG],
    [/privacy\s+guard/i, LOOSE],
    [/class="?pg-/i, GENERIC],
    [/privacyguard\.com/i, STRONG],
  ],
  myscoreiq: [
    [/myscoreiq/i, STRONG],
    [/my\s+score\s+iq/i, LOOSE],
    [/class="?msiq-/i, GENERIC],
    [/myscoreiq\.com/i, STRONG],
  ],
  creditkarma: [
    [/creditkarma/i, STRONG],
    [/credit\s+karma/i, LOOSE],
    [/class="?ck-/i, GENERIC],
  ],
  annualcreditreport: [
    [/annualcreditreport/i, STRONG],
    [/annual\s+credit\s+report/i, GENERIC],
    // Legal boilerplate on many provider reports, so it counts only as a generic mark.
    [/Free\s+Annual\s+Credit\s+Report/i, GENERIC],
    [/centralsource/i, LOOSE],
    [/Disclosure\s+Report/i, GENERIC],
    [/Your\s+Free\s+Credit\s+Report/i, GENERIC],
  ],
  experian: [
    [/experian\.com/i, GENERIC],
    [/Experian\s+Credit\s+Report/i, GENERIC],
    [/class="?experian-/i, GENERIC],
    [/data-experian/i, GENERIC],
    [/FICO[^\n]{0,20}Score[^\n]{0,10}8/i, GENERIC],
    [/Experian\s+Member/i, GENERIC],
    [/Potentially\s+Negative\s+Information/i, GENERIC],
    [/Your\s+Experian\s+Credit\s+Report/i, GENERIC],
  ],
  transunion: [
    [/transunion\.com/i, GENERIC],
    [/TransUnion\s+Credit\s+Report/i, GENERIC],
    [/class="?tu-/i, GENERIC],
    [/data-transunion/i, GENERIC],
    [/VantageScore[^\n]{0,20}3\.0/i, GENERIC],
    [/TransUnion\s+Member/i, GENERIC],
    [/TrueVision/i, GENERIC],
    [/Your\s+TransUnion\s+Credit\s+Report/i, GENERIC],
    [/Trade\s*Line\s*Information/i, GENERIC],
  ],
  equifax: [
    [/equifax\.com/i, GENERIC],
    [/myequifax/i, GENERIC],
    [/Equifax\s+Credit\s+Report/i, GENERIC],
    [/class="?efx-/i, GENERIC],
    [/data-equifax/i, GENERIC],
    [/Equifax\s+Member/i, GENERIC],
    [/Your\s+Equifax\s+Credit\s+Report/i, GENERIC],
    [/Equifax\s+Core\s+Credit/i, GENERIC],
  ],
  unknown: [],
};

// Every pattern here is bounded (no open-ended .* or [^x]*), so a large hostile file cannot make a
// signature scan super-linear.
// Format-specific marks: meta tags, stylesheets and scripts in HTML; header and footer lines in PDFs.
const FORMAT_SCAN_CHARS = 128 * 1024;
const HTML_SIGNATURES: Array<[CreditReportSource, string, RegExp]> = [
  ['identityiq', 'meta:identityiq', /<meta[^>]{0,300}identityiq/i],
  ['smartcredit', 'meta:smartcredit', /<meta[^>]{0,300}smartcredit/i],
  ['identityiq', 'stylesheet:identityiq', /href="[^"]{0,300}identityiq[^"]{0,300}\.css"/i],
  ['smartcredit', 'stylesheet:smartcredit', /href="[^"]{0,300}smartcredit[^"]{0,300}\.css"/i],
  ['identityiq', 'script:identityiq', /src="[^"]{0,300}identityiq[^"]{0,300}\.js"/i],
  ['smartcredit', 'script:smartcredit', /src="[^"]{0,300}smartcredit[^"]{0,300}\.js"/i],
];
const PDF_SIGNATURES: Array<[CreditReportSource, string, RegExp]> = [
  ['identityiq', 'pdf-header:identityiq', /Provided\s+by\s+IdentityIQ/i],
  ['smartcredit', 'pdf-header:smartcredit', /Powered\s+by\s+SmartCredit/i],
  ['privacyguard', 'pdf-header:privacyguard', /PrivacyGuard\s+Member\s+Report/i],
];

// Bureau detection patterns
const BUREAU_PATTERNS = {
  transunion: [/\btransunion\b/i, /trans\s*union/i, /\btruevision\b/i],
  experian: [/\bexperian\b/i, /\bexperian\s+member\b/i],
  equifax: [/\bequifax\b/i, /\bmyequifax\b/i],
};

export function detectCreditReportSource(content: string): SourceDetectionResult {
  return detectWith(content, []);
}

function detectWith(content: string, formatSignatures: Array<[CreditReportSource, string, RegExp]>): SourceDetectionResult {
  const matchedSignatures: string[] = [];
  const weights = new Map<CreditReportSource, number>();
  const specific = new Map<CreditReportSource, number>();
  const add = (source: CreditReportSource, label: string, weight: number) => {
    matchedSignatures.push(`${source}: ${label}`);
    weights.set(source, (weights.get(source) ?? 0) + weight);
    if (weight > GENERIC) specific.set(source, (specific.get(source) ?? 0) + weight);
  };

  for (const [source, signatures] of Object.entries(SOURCE_SIGNATURES) as Array<[CreditReportSource, Signature[]]>) {
    for (const [pattern, weight] of signatures) {
      if (pattern.test(content)) add(source, pattern.source, weight);
    }
  }
  // Format marks sit in the HTML head or a PDF's first and last pages: scan only those ends of a large file.
  const ends = content.length > 2 * FORMAT_SCAN_CHARS ? `${content.slice(0, FORMAT_SCAN_CHARS)}\n${content.slice(-FORMAT_SCAN_CHARS)}` : content;
  for (const [source, label, pattern] of formatSignatures) {
    if (pattern.test(ends)) add(source, label, STRONG);
  }

  // The provider-specific total decides. On a tie, a provider with a dedicated parser wins (its reports
  // quote other services' names, e.g. the annualcreditreport.com legal line), then the total weight.
  // A report with no provider-specific mark falls back to total weight so a bureau-direct report
  // still names its bureau.
  let bestSource: CreditReportSource = 'unknown';
  let bestSpecific = 0;
  let bestTotal = 0;
  for (const [source, total] of weights) {
    const specificTotal = specific.get(source) ?? 0;
    const dedicated = Number(specificTotal > 0 && hasDedicatedParser(source));
    const bestDedicated = Number(bestSpecific > 0 && hasDedicatedParser(bestSource));
    if (specificTotal > bestSpecific
      || (specificTotal === bestSpecific && (dedicated > bestDedicated || (dedicated === bestDedicated && total > bestTotal)))) {
      bestSource = source;
      bestSpecific = specificTotal;
      bestTotal = total;
    }
  }

  // Generic marks help pick the source but never raise confidence: only provider-specific weight does.
  // High: two strong marks' worth. Medium: one. Generic bureau marks alone stay low.
  const specificWeight = specific.get(bestSource) ?? 0;
  const confidence: SourceDetectionResult['confidence'] = specificWeight >= 2 * STRONG ? 'high' : specificWeight >= STRONG ? 'medium' : 'low';

  return {
    source: bestSource,
    confidence,
    detectedBureau: detectBureau(content),
    signatures: matchedSignatures,
    specificSources: [...specific.keys()],
  };
}

/**
 * True only for evidence of a free annual disclosure: AnnualCreditReport above low confidence and no other
 * provider with a provider-specific mark. (High confidence is unreachable for this source: its only strong mark
 * is the annualcreditreport name, and the rest of its marks are loose or generic.) A monitoring service's report that merely carries the
 * annualcreditreport.com legal line therefore does not qualify. Detection without per-provider data does not qualify.
 */
export function isConfidentAnnualDisclosure(detection: SourceDetectionResult | undefined): boolean {
  if (!detection || detection.source !== 'annualcreditreport' || detection.confidence === 'low' || !detection.specificSources) return false;
  return detection.specificSources.every((source) => source === 'annualcreditreport');
}

export function detectBureau(content: string): 'transunion' | 'experian' | 'equifax' | 'combined' | undefined {
  const normalized = content.toLowerCase();
  const bureausFound: Array<'transunion' | 'experian' | 'equifax'> = [];

  for (const bureau of ['transunion', 'experian', 'equifax'] as const) {
    const patterns = BUREAU_PATTERNS[bureau];
    if (patterns.some((pattern) => pattern.test(content))) {
      bureausFound.push(bureau);
      continue;
    }

    // Full bureau-name fallback only; avoids EX/EQ/TU token collisions.
    if (normalized.includes(` ${bureau} `) || normalized.startsWith(`${bureau} `) || normalized.endsWith(` ${bureau}`)) {
      bureausFound.push(bureau);
    }
  }

  if (bureausFound.length === 0) return undefined;
  if (bureausFound.length === 1) return bureausFound[0];
  return 'combined';
}

/** HTML detection: the shared signatures plus HTML meta, stylesheet and script marks. */
export function detectHtmlSource(html: string): SourceDetectionResult {
  return detectWith(html, HTML_SIGNATURES);
}

/** PDF detection (from extracted text): the shared signatures plus provider header and footer lines. */
export function detectPdfSource(text: string): SourceDetectionResult {
  return detectWith(text, PDF_SIGNATURES);
}
