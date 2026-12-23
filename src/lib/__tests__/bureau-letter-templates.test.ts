import { describe, expect, it } from 'vitest';
import {
  chooseBureauLetterTemplate,
  renderBureauTemplateFacts,
  type BureauLetterFacts,
} from '@/lib/bureau-letter-templates';

const baseFacts: BureauLetterFacts = {
  today: '2026-12-22',
  itemLabel: 'Example Bank account',
};

describe('chooseBureauLetterTemplate', () => {
  it('uses first dispute when this item has no earlier dispute with the bureau', () => {
    expect(chooseBureauLetterTemplate(baseFacts)).toMatchObject({ template: 'first_dispute' });
  });

  it('uses method of verification for a recorded verified response', () => {
    expect(chooseBureauLetterTemplate({
      ...baseFacts,
      earlierDispute: { date: '2026-10-01', result: 'verified', trackingNumber: 'TRK-1' },
    })).toMatchObject({ template: 'method_of_verification' });
  });

  it('refuses method of verification when there is no recorded bureau response', () => {
    expect(chooseBureauLetterTemplate({
      ...baseFacts,
      earlierDispute: { date: '2026-10-01' },
    })).toMatchObject({ missingFact: 'bureau response' });
  });

  it('uses missed deadline only after a no-response deadline has passed', () => {
    expect(chooseBureauLetterTemplate({
      ...baseFacts,
      earlierDispute: { date: '2026-10-01', result: 'no_response' },
      deadline: '2026-11-15',
    })).toMatchObject({ template: 'missed_deadline' });
    expect(chooseBureauLetterTemplate({
      ...baseFacts,
      earlierDispute: { date: '2026-10-01', result: 'no_response' },
      deadline: '2026-12-30',
    })).toMatchObject({ missingFact: 'passed deadline' });
  });

  it.each([45, 50] as const)('refuses a %i-day missed deadline until its recorded deadline passes', (days) => {
    expect(chooseBureauLetterTemplate({
      ...baseFacts,
      today: '2026-12-15',
      earlierDispute: { date: '2026-11-01', result: 'no_response' },
      responseClockDays: days,
    })).toMatchObject({ missingFact: 'passed deadline' });
  });

  it('uses new evidence for a verified response with facts the earlier letter did not cite', () => {
    expect(chooseBureauLetterTemplate({
      ...baseFacts,
      earlierDispute: { date: '2026-10-01', result: 'verified' },
      newFacts: ['The payment history is reported incorrectly'],
    })).toMatchObject({ template: 'new_evidence' });
  });

  it('uses method of verification when no new facts are recorded', () => {
    expect(chooseBureauLetterTemplate({
      ...baseFacts,
      earlierDispute: { date: '2026-10-01', result: 'verified' },
    })).toMatchObject({ template: 'method_of_verification' });
  });

  it('uses a frivolous-notice reply only with the bureau reason', () => {
    expect(chooseBureauLetterTemplate({
      ...baseFacts,
      earlierDispute: { date: '2026-10-01', result: 'frivolous' },
      frivolousReason: 'The bureau says the dispute was too vague',
    })).toMatchObject({ template: 'frivolous_reply' });
    expect(chooseBureauLetterTemplate({
      ...baseFacts,
      earlierDispute: { date: '2026-10-01', result: 'frivolous' },
    })).toMatchObject({ missingFact: 'frivolous-notice reason' });
  });

  it('uses obsolete item only when the reporting period has ended', () => {
    expect(chooseBureauLetterTemplate({
      ...baseFacts,
      reportingPeriodEnded: true,
    })).toMatchObject({ template: 'obsolete_item' });
    expect(chooseBureauLetterTemplate({
      ...baseFacts,
      reportDate: '2026-01-01',
    })).toMatchObject({ missingFact: 'reporting-period end' });
  });

  it('does not count an earlier CFPB complaint as a bureau dispute', () => {
    expect(chooseBureauLetterTemplate({
      ...baseFacts,
      earlierDisputes: [{ date: '2026-10-01', target: 'cfpb', result: 'no_response' }],
    })).toMatchObject({ template: 'first_dispute' });
  });

  it('does not count a singular CFPB complaint as a bureau dispute', () => {
    expect(chooseBureauLetterTemplate({
      ...baseFacts,
      earlierDispute: { date: '2026-10-01', target: 'cfpb', result: 'no_response' },
    })).toMatchObject({ template: 'first_dispute' });
  });
});

describe('renderBureauTemplateFacts', () => {
  it('prints the earlier date and only prints a recorded tracking number', () => {
    expect(renderBureauTemplateFacts({
      template: 'method_of_verification',
      facts: { ...baseFacts, earlierDispute: { date: '2026-10-01', result: 'verified', trackingNumber: 'TRK-1' } },
    })).toContain('10/1/2026');
    expect(renderBureauTemplateFacts({
      template: 'method_of_verification',
      facts: { ...baseFacts, earlierDispute: { date: '2026-10-01', result: 'verified' } },
    })).not.toContain('Tracking');
  });

  it('states a known wrong field without leaving placeholders', () => {
    const text = renderBureauTemplateFacts({
      template: 'first_dispute',
      facts: {
        ...baseFacts,
        wrongField: { field: 'payment status', reported: 'Late', accurate: 'Paid on time' },
      },
    });
    expect(text).toContain('payment status is reported as Late. The accurate information is Paid on time.');
    expect(text).not.toMatch(/[\[\]{}]/);
  });
});
