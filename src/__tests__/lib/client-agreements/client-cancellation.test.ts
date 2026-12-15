// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { decideClientCancellation } from '@/lib/client-agreements/cancellation-window';

const now = new Date('2026-12-14T12:00:00.000Z');
const future = new Date('2026-12-17T12:00:00.000Z');
const past = new Date('2026-12-14T11:59:59.000Z');

describe('decideClientCancellation (CROA Cancellation Window)', () => {
  it('allows cancelling a signed agreement before the deadline recorded at signing', () => {
    expect(decideClientCancellation({ status: 'signed', cancellationDeadline: future }, now)).toEqual({ allowed: true });
  });

  it('refuses once the deadline has passed', () => {
    expect(decideClientCancellation({ status: 'signed', cancellationDeadline: past }, now)).toEqual({ allowed: false, reason: 'window_closed' });
  });

  it('refuses exactly at the deadline (the window is open strictly before it)', () => {
    expect(decideClientCancellation({ status: 'signed', cancellationDeadline: now }, now)).toEqual({ allowed: false, reason: 'window_closed' });
  });

  it('refuses an agreement that is already cancelled', () => {
    expect(decideClientCancellation({ status: 'cancelled', cancellationDeadline: future }, now)).toEqual({ allowed: false, reason: 'already_cancelled' });
  });

  it.each(['draft', 'pending', 'expired', null])('refuses an unsigned agreement (status %s)', (status) => {
    expect(decideClientCancellation({ status, cancellationDeadline: null }, now)).toEqual({ allowed: false, reason: 'not_signed' });
  });

  it('refuses a signed agreement with no recorded deadline instead of guessing one', () => {
    expect(decideClientCancellation({ status: 'signed', cancellationDeadline: null }, now)).toEqual({ allowed: false, reason: 'window_closed' });
  });
});
