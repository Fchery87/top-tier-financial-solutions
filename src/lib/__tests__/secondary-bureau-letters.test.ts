// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { renderPackets } from '@/lib/mail-dispatch/pdf';
import { buildSecondaryBureauLetter, SECONDARY_LETTER_KINDS } from '@/lib/secondary-bureau-letters';
import { getAllSecondaryBureaus } from '@/lib/secondary-bureaus';

const identity = { fullName: 'Pat Doe', streetAddress: '1 Test St', city: 'Austin', state: 'TX', zip: '78701', dateOfBirth: '1990-02-03', ssnLast4: '1234' };
const date = new Date('2026-12-22T15:00:00.000Z');

describe('secondary agency freeze and opt-out letters', () => {
  it.each(getAllSecondaryBureaus().flatMap((bureau) => SECONDARY_LETTER_KINDS.map((kind) => [bureau.id, kind] as const)))(
    'prints a one-page %s %s letter to the configured address, citing no statute',
    async (id, kind) => {
      const bureau = getAllSecondaryBureaus().find((candidate) => candidate.id === id)!;
      const packet = buildSecondaryBureauLetter({ kind, bureau, identity, date });

      expect(packet.sender).toBe('Pat Doe\n1 Test St\nAustin, TX 78701');
      expect(packet.recipient).toBe(bureau.address.trim());
      expect(packet.letter).toContain('December 22, 2026');
      expect(packet.letter).toContain('Date of birth: 1990-02-03');
      expect(packet.letter).toContain('Social Security number (last 4): 1234');
      expect(packet.letter).toContain(kind === 'freeze' ? 'security freeze' : 'opt me out');
      expect(packet.letter).not.toMatch(/U\.?S\.?C|FCRA|§|Fair Credit|section \d/i);

      const rendered = await renderPackets([{ id, files: [], ...packet }], false);
      expect('bytes' in rendered).toBe(true);
      expect((await PDFDocument.load((rendered as { bytes: Uint8Array }).bytes)).getPageCount()).toBe(1);
    },
  );

  it('leaves out the identifiers the client record does not hold', () => {
    const { letter } = buildSecondaryBureauLetter({
      kind: 'freeze', bureau: getAllSecondaryBureaus()[0], date,
      identity: { ...identity, dateOfBirth: undefined, ssnLast4: undefined },
    });
    expect(letter).not.toMatch(/Date of birth|Social Security/);
  });
});
