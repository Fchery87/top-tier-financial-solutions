import { formatCalendarDate } from '@/lib/letter-rendering/letter-dates';

export type BureauLetterTemplate =
  | 'first_dispute'
  | 'method_of_verification'
  | 'missed_deadline'
  | 'new_evidence'
  | 'frivolous_reply'
  | 'obsolete_item';

export interface EarlierBureauDispute {
  date: string;
  result?: 'verified' | 'no_response' | 'frivolous' | 'updated' | 'deleted';
  trackingNumber?: string | null;
  target?: 'bureau' | 'cfpb' | string;
}

export interface BureauLetterFacts {
  today: string;
  itemLabel: string;
  earlierDispute?: EarlierBureauDispute;
  earlierDisputes?: EarlierBureauDispute[];
  deadline?: string;
  responseClockDays?: 45 | 50;
  newFacts?: string[];
  frivolousReason?: string;
  reportingPeriodEnded?: boolean;
  reportDate?: string;
  wrongField?: { field: string; reported: string; accurate: string };
}

export type BureauTemplateChoice =
  | { template: BureauLetterTemplate; warning?: string }
  | { missingFact: string };

function validText(value: string | null | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function bureauDisputes(facts: BureauLetterFacts): EarlierBureauDispute[] {
  return (facts.earlierDisputes ?? (facts.earlierDispute ? [facts.earlierDispute] : []))
    .filter(dispute => dispute.target !== 'cfpb');
}

function latestDispute(facts: BureauLetterFacts): EarlierBureauDispute | undefined {
  return facts.earlierDispute ?? bureauDisputes(facts).at(-1);
}

function deadlineFor(facts: BureauLetterFacts, dispute: EarlierBureauDispute | undefined): string | undefined {
  if (validText(facts.deadline)) return facts.deadline;
  if (!dispute || !facts.responseClockDays || !validText(dispute.date)) return undefined;
  const date = new Date(`${dispute.date}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return undefined;
  date.setUTCDate(date.getUTCDate() + facts.responseClockDays);
  return date.toISOString().slice(0, 10);
}

function passed(date: string | undefined, today: string): boolean {
  return Boolean(date && date < today);
}

/** Selects a deterministic bureau template from facts already recorded by staff or the system. */
export function chooseBureauLetterTemplate(facts: BureauLetterFacts): BureauTemplateChoice {
  const dispute = latestDispute(facts);

  if (facts.reportingPeriodEnded) return { template: 'obsolete_item' };
  if (facts.reportDate && facts.reportingPeriodEnded === undefined) return { missingFact: 'reporting-period end' };

  if (dispute?.result === 'frivolous') {
    return validText(facts.frivolousReason)
      ? { template: 'frivolous_reply' }
      : { missingFact: 'frivolous-notice reason' };
  }

  if (dispute?.result === 'no_response') {
    const deadline = deadlineFor(facts, dispute);
    return passed(deadline, facts.today)
      ? { template: 'missed_deadline' }
      : { missingFact: deadline ? 'passed deadline' : 'deadline' };
  }

  if (dispute?.result === 'verified') {
    if ((facts.newFacts ?? []).some(validText)) return { template: 'new_evidence' };
    return { template: 'method_of_verification' };
  }

  if (bureauDisputes(facts).length === 0) {
    return {
      template: 'first_dispute',
      warning: 'No specific reporting error has been recorded.',
    };
  }

  return { missingFact: 'bureau response' };
}

function dateText(date: string): string {
  return formatCalendarDate(date);
}

/** Renders only validated recorded facts. It deliberately has no placeholder fallback. */
export function renderBureauTemplateFacts(input: {
  template: BureauLetterTemplate;
  facts: BureauLetterFacts;
}): string {
  const { facts, template } = input;
  const lines: string[] = [`Template: ${template}`, `Subject: ${facts.itemLabel}`];
  const dispute = latestDispute(facts);

  if (dispute?.date) lines.push(`Earlier dispute date: ${dateText(dispute.date)}`);
  if (validText(dispute?.trackingNumber)) lines.push(`Tracking number: ${dispute.trackingNumber.trim()}`);
  if (facts.wrongField && validText(facts.wrongField.field) && validText(facts.wrongField.reported) && validText(facts.wrongField.accurate)) {
    lines.push(`${facts.wrongField.field.trim()} is reported as ${facts.wrongField.reported.trim()}. The accurate information is ${facts.wrongField.accurate.trim()}.`);
  }
  if (template === 'frivolous_reply' && validText(facts.frivolousReason)) lines.push(`The bureau stated: ${facts.frivolousReason.trim()}`);
  if (template === 'new_evidence') lines.push(...(facts.newFacts ?? []).filter(validText).map(fact => `New fact: ${fact.trim()}`));
  if (template === 'missed_deadline') {
    const deadline = deadlineFor(facts, dispute);
    if (deadline) lines.push(`Response deadline: ${dateText(deadline)}`);
  }
  return lines.join('\n');
}
