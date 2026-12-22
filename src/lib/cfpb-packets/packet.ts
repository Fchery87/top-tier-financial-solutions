export type CfpbTimelineEntry = {
  dispute_id: string;
  bureau: string;
  round: number | null;
  sent_at: string | null;
  tracking_number: string | null;
  outcome: string | null;
  response_received_at: string | null;
};

export type CfpbFinding = {
  item_id: string;
  bureau: string;
  text: string;
};

export type CfpbPacketInput = {
  client_name: string;
  item_label: string;
  current_dispute_id: string;
  timeline: CfpbTimelineEntry[];
  findings: CfpbFinding[];
  prior_dispute_count: number;
};

export type CfpbPacket = CfpbPacketInput & {
  narrative: string;
};

function display(value: string | null | undefined, fallback = 'Not recorded'): string {
  return value?.trim() || fallback;
}

function date(value: string | null): string {
  if (!value) return 'Not recorded';
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? 'Not recorded' : parsed.toISOString().slice(0, 10);
}

export function assembleCfpbPacket(input: CfpbPacketInput): CfpbPacket {
  const timeline = [...input.timeline].sort((a, b) => {
    const left = a.sent_at ? Date.parse(a.sent_at) : Number.MAX_SAFE_INTEGER;
    const right = b.sent_at ? Date.parse(b.sent_at) : Number.MAX_SAFE_INTEGER;
    return left - right || a.dispute_id.localeCompare(b.dispute_id);
  });
  const findings = input.findings.filter(finding => finding.text.trim());
  const chronology = timeline.length === 0
    ? 'No prior CRA dispute records were available.'
    : timeline.map((entry, index) => [
      `${index + 1}. ${entry.bureau} (round ${entry.round ?? 'unknown'})`,
      `sent ${date(entry.sent_at)}`,
      `tracking ${display(entry.tracking_number)}`,
      `outcome ${display(entry.outcome)}`,
      `response ${date(entry.response_received_at)}`,
    ].join('; ')).join('\n');
  const unresolved = findings.length === 0
    ? 'Please see my earlier disputes, included with this complaint, for what I believe is wrong.'
    : findings.map(finding => `- ${finding.bureau}: “${finding.text.trim()}”`).join('\n');
  const narrative = [
    `My name is ${input.client_name}. I am filing this complaint about how ${input.item_label} is reported on my credit report.`,
    `I have included ${input.prior_dispute_count} earlier dispute record${input.prior_dispute_count === 1 ? '' : 's'} with the credit reporting agencies for review.`,
    '',
    'My earlier disputes:',
    chronology,
    '',
    'What is still wrong:',
    unresolved,
    '',
    `Requested resolution: I ask that the reporting described above be investigated, that inaccurate information be corrected or deleted, and that I be sent the result of the investigation.`,
  ].join('\n');
  return { ...input, timeline, findings, narrative };
}
