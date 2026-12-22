import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AutomationStatus } from '@/components/workspace/AutomationStatus';

const fetchMock = vi.fn();

describe('AutomationStatus', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', fetchMock);
  });

  function mockStatsResponse() {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        emailsSentToday: 1,
        emailsFailedToday: 0,
        pendingEmails: 0,
        automationsActive: 4,
        disputeEscalations: {
          eligibleNow: 2,
          escalatedLast24h: 1,
          lastRunAt: new Date().toISOString(),
          lastRunSuccess: true,
          lastRunDryRun: false,
          lastRunChecked: 2,
          lastRunEscalated: 1,
          lastRunWouldEscalate: 0,
          lastRunSkipped: 1,
          lastRunError: null,
          health: 'healthy',
        },
        recentFailures: [],
      }),
    });
  }

  it('runs escalation dry run from the dashboard', async () => {
    mockStatsResponse();
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ success: true, dry_run: true, checked: 2, escalated: 0, would_escalate: 2, skipped: 0 }),
    });
    mockStatsResponse();

    render(<AutomationStatus />);

    const dryRunButton = await screen.findByRole('button', { name: /run dry-run/i });
    await userEvent.click(dryRunButton);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/api/workspace/automation/dispute-escalations/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dryRun: true }),
      });
    });

    expect(await screen.findByText(/dry run complete/i)).toBeInTheDocument();
  });

  it('runs escalation live from the dashboard', async () => {
    mockStatsResponse();
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ success: true, dry_run: false, checked: 2, escalated: 1, would_escalate: 0, skipped: 1 }),
    });
    mockStatsResponse();

    render(<AutomationStatus />);

    const runLiveButton = await screen.findByRole('button', { name: /run live/i });
    await userEvent.click(runLiveButton);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/api/workspace/automation/dispute-escalations/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dryRun: false }),
      });
    });

    expect(await screen.findByText(/live run complete/i)).toBeInTheDocument();
  });

  async function runLive(result: Record<string, unknown>) {
    mockStatsResponse();
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ dry_run: false, checked: 3, escalated: 1, would_escalate: 0, skipped: 0, ...result }) });
    mockStatsResponse();
    render(<AutomationStatus />);
    await userEvent.click(await screen.findByRole('button', { name: /run live/i }));
  }

  it.each([
    ['disputes errored', { success: false, errored: 2 }, /live run failed: 2 disputes could not be escalated/i],
    ['one dispute errored', { success: false, errored: 1 }, /live run failed: 1 dispute could not be escalated/i],
    ['the run reports no success', { success: false }, /live run failed/i],
  ])('shows an error, not completion, when %s', async (_label, result, message) => {
    await runLive(result);

    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(screen.queryByText(/live run complete/i)).not.toBeInTheDocument();
  });

  it('says how many disputes need manual follow-up', async () => {
    await runLive({ success: true, errored: 0, skip_reasons: [{ dispute_id: 'd-1', reason: 'manual_follow_up' }, { dispute_id: 'd-2', reason: 'not_disputing' }] });

    expect(await screen.findByText(/live run complete.*1 needs manual follow-up/i)).toBeInTheDocument();
  });
});

describe('AutomationStatus manual follow-up list', () => {
  const stats = (manualFollowUp: unknown, extra: Record<string, unknown> = {}) => ({
    ok: true,
    json: async () => ({
      emailsSentToday: 0, emailsFailedToday: 0, pendingEmails: 0, automationsActive: 0, recentFailures: [],
      disputeEscalations: {
        eligibleNow: 0, escalatedLast24h: 0, lastRunAt: new Date().toISOString(), lastRunSuccess: true, lastRunDryRun: false,
        lastRunChecked: 2, lastRunEscalated: 0, lastRunWouldEscalate: 0, lastRunSkipped: 2, lastRunError: null,
        health: 'healthy', manualFollowUp, ...extra,
      },
    }),
  });
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', fetchMock);
  });

  it('lists each dispute from the daily run with a plain reason and a link, without a manual run', async () => {
    fetchMock.mockResolvedValue(stats({
      total: 27,
      items: [
        { dispute_id: 'aaaaaaaa-1', reason: 'letter_identity_incomplete' },
        { dispute_id: 'bbbbbbbb-2', reason: 'manual_follow_up', item_kind: 'personal_info' },
      ],
    }));
    render(<AutomationStatus />);

    expect(await screen.findByRole('heading', { name: 'Needs manual follow-up (27)' })).toBeInTheDocument();
    const rows = within(screen.getByRole('list', { name: 'Disputes needing manual follow-up' })).getAllByRole('listitem');
    expect(rows[0]).toHaveTextContent('The client name or address is incomplete');
    expect(rows[1]).toHaveTextContent('Personal-information disputes are not escalated automatically');
    expect(screen.getByRole('link', { name: 'Open dispute aaaaaaaa' })).toHaveAttribute('href', '/workspace/disputes?dispute=aaaaaaaa-1');
    expect(screen.getByText('Showing 2 of 27.')).toBeInTheDocument();
  });

  it('says when nothing needs follow-up', async () => {
    fetchMock.mockResolvedValue(stats({ total: 0, items: [] }));
    render(<AutomationStatus />);
    expect(await screen.findByText('Nothing from the last live run needs follow-up.')).toBeInTheDocument();
  });

  it('says when the status cannot be loaded', async () => {
    fetchMock.mockResolvedValue({ ok: false, json: async () => ({}) });
    render(<AutomationStatus />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load automation status');
  });
});
