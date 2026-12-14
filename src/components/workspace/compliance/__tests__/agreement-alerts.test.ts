import { describe, expect, it } from 'vitest';
import { buildAgreementAlerts, clientAgreementsHref } from '@/components/workspace/compliance/agreement-alerts';

const now = new Date('2026-12-14T12:00:00.000Z');

describe('buildAgreementAlerts', () => {
  it('links each pending agreement alert to that client, not to the template list', () => {
    const alerts = buildAgreementAlerts([
      { client_id: 'c1', client_name: 'Jo Client', status: 'pending', cancellation_deadline: null },
    ], now);

    expect(alerts).toEqual([{
      type: 'warning',
      title: 'Agreement awaiting signature: Jo Client',
      description: 'The client was sent an agreement but has not signed it yet.',
      action: { label: 'Open client', href: '/workspace/clients/c1/overview' },
    }]);
    expect(alerts.every((alert) => alert.action?.href !== '/workspace/agreements')).toBe(true);
  });

  it('alerts only signed agreements still inside the cancellation window', () => {
    const alerts = buildAgreementAlerts([
      { client_id: 'c2', client_name: 'In Window', status: 'signed', cancellation_deadline: '2026-12-16T00:00:00.000Z' },
      { client_id: 'c3', client_name: 'Past Window', status: 'signed', cancellation_deadline: '2026-12-01T00:00:00.000Z' },
    ], now);

    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ type: 'info', action: { href: '/workspace/clients/c2/overview' } });
  });

  it('caps the per-client alerts and summarizes the rest', () => {
    const many = Array.from({ length: 8 }, (_, index) => ({
      client_id: `c${index}`, client_name: `Client ${index}`, status: 'pending', cancellation_deadline: null,
    }));

    const alerts = buildAgreementAlerts(many, now);

    expect(alerts).toHaveLength(6);
    expect(alerts[5]).toMatchObject({ title: '3 more agreements need attention' });
  });

  it('encodes the client id in the link', () => {
    expect(clientAgreementsHref('a/b')).toBe('/workspace/clients/a%2Fb/overview');
  });
});
