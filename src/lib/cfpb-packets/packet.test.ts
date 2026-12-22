import { describe, expect, it } from 'vitest';
import { assembleCfpbPacket } from './packet';

describe('assembleCfpbPacket', () => {
  it('creates a portal-ready narrative with chronological history and quoted findings', () => {
    const packet = assembleCfpbPacket({
      client_name: 'Pat Doe',
      item_label: 'Example Bank collection account',
      current_dispute_id: 'current',
      prior_dispute_count: 2,
      timeline: [
        { dispute_id: 'later', bureau: 'experian', round: 2, sent_at: '2026-03-10T00:00:00.000Z', tracking_number: 'LATER', outcome: 'verified', response_received_at: '2026-04-20T00:00:00.000Z' },
        { dispute_id: 'first', bureau: 'transunion', round: 1, sent_at: '2026-01-10T00:00:00.000Z', tracking_number: 'FIRST', outcome: 'verified', response_received_at: null },
      ],
      findings: [{ item_id: 'item-1', bureau: 'transunion', text: 'The balance changed after verification.' }],
    });
    expect(packet.narrative.indexOf('transunion')).toBeLessThan(packet.narrative.indexOf('experian'));
    expect(packet.narrative).toContain('tracking FIRST');
    expect(packet.narrative).toContain('“The balance changed after verification.”');
    expect(packet.narrative).toContain('Requested resolution');
  });

  it('uses explicit empty-state language without inventing evidence', () => {
    const packet = assembleCfpbPacket({ client_name: 'Pat Doe', item_label: 'account', current_dispute_id: 'd', prior_dispute_count: 0, timeline: [], findings: [] });
    expect(packet.narrative).toContain('No prior CRA dispute records were available.');
    expect(packet.narrative).toContain('Please see my earlier disputes, included with this complaint, for what I believe is wrong.');
  });
});
