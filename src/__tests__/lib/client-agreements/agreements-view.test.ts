// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { cancellationWindow } from '@/lib/client-agreements/cancellation-window';

const now = new Date('2026-12-14T12:00:00.000Z');

describe('cancellationWindow', () => {
  it('is open for a signed agreement before its 3-business-day deadline', () => {
    expect(cancellationWindow({ status: 'signed', cancellationDeadline: new Date('2026-12-17T12:00:00.000Z') }, now)).toBe('open');
  });
  it('is closed once the deadline has passed', () => {
    expect(cancellationWindow({ status: 'signed', cancellationDeadline: new Date('2026-12-14T11:59:59.000Z') }, now)).toBe('closed');
  });
  it('does not apply to pending, cancelled or expired agreements, or a signed one without a deadline', () => {
    expect(cancellationWindow({ status: 'pending', cancellationDeadline: null }, now)).toBe('not_applicable');
    expect(cancellationWindow({ status: 'cancelled', cancellationDeadline: new Date('2026-12-17T00:00:00.000Z') }, now)).toBe('not_applicable');
    expect(cancellationWindow({ status: 'expired', cancellationDeadline: null }, now)).toBe('not_applicable');
    expect(cancellationWindow({ status: 'signed', cancellationDeadline: null }, now)).toBe('not_applicable');
  });
});
