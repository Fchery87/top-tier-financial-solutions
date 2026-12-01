import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ScoresTab, localToday, type ScoreRow } from '@/components/workspace/client-detail/ScoresTab';

const refresh = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));

const row = (over: Partial<ScoreRow>): ScoreRow => ({
  id: 'r1', score_transunion: 600, score_experian: 610, score_equifax: 620, average_score: 610,
  source: 'credit_report', notes: null, recorded_at: '2026-01-05T12:00:00.000Z', ...over,
});
const history = [
  row({ id: 'imp' }),
  row({ id: 'man', source: 'manual_entry', score_transunion: 650, score_experian: null, score_equifax: null, average_score: 650, notes: 'App — hi', recorded_at: '2026-02-05T12:00:00.000Z' }),
];
const markers = [{ date: '2026-01-10', kind: 'round' as const, label: 'Round 1 sent' }];

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ id: 'x' }), { status: 201 })));
});

describe('ScoresTab', () => {
  it('shows a source label per row and delete only for manual rows', () => {
    render(<ScoresTab clientId="c1" canWrite history={history} markers={markers} />);
    expect(screen.getByText('Manual')).toBeInTheDocument();
    expect(screen.getByText('Import')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /Delete manual entry/ })).toHaveLength(1);
    expect(screen.getByText('App — hi')).toBeInTheDocument();
    expect(screen.getByTestId('marker-round')).toBeInTheDocument();
  });

  it('hides add and delete controls without write access', () => {
    render(<ScoresTab clientId="c1" canWrite={false} history={history} markers={[]} />);
    expect(screen.queryByRole('button', { name: 'Add scores' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Delete manual entry/ })).toBeNull();
  });

  it('disables submit until a score and source are entered, then posts', async () => {
    const user = userEvent.setup();
    render(<ScoresTab clientId="c1" canWrite history={[]} markers={[]} />);
    await user.click(screen.getByRole('button', { name: 'Add scores' }));
    const dialog = screen.getByRole('dialog');
    const submit = within(dialog).getByRole('button', { name: 'Save scores' });
    expect(submit).toBeDisabled();
    await user.type(within(dialog).getByLabelText('Experian'), '640');
    expect(submit).toBeDisabled();
    await user.type(within(dialog).getByLabelText('Source'), 'Client app');
    expect(submit).toBeEnabled();
    await user.click(submit);
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/workspace/clients/c1/scores', expect.objectContaining({ method: 'POST' })));
    const body = JSON.parse((vi.mocked(fetch).mock.calls[0][1] as RequestInit).body as string);
    expect(body).toMatchObject({ experian: 640, sourceLabel: 'Client app' });
    await waitFor(() => expect(refresh).toHaveBeenCalled());
  });

  it('confirms before deleting a manual row', async () => {
    const user = userEvent.setup();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
    render(<ScoresTab clientId="c1" canWrite history={history} markers={[]} />);
    await user.click(screen.getByRole('button', { name: /Delete manual entry/ }));
    expect(fetch).not.toHaveBeenCalled();
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete entry' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/workspace/clients/c1/scores/man', { method: 'DELETE' }));
  });

  it('lists markers as text under the chart and hides the list without history', () => {
    const { unmount } = render(<ScoresTab clientId="c1" canWrite history={history} markers={markers} />);
    expect(screen.getByRole('list', { name: 'Chart markers' })).toHaveTextContent('Round 1 sent');
    unmount();
    render(<ScoresTab clientId="c1" canWrite history={[]} markers={markers} />);
    expect(screen.queryByRole('list', { name: 'Chart markers' })).toBeNull();
  });

  it('shows the route validation message in the form', async () => {
    const user = userEvent.setup();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'Too big' }), { status: 400 })));
    render(<ScoresTab clientId="c1" canWrite history={[]} markers={[]} />);
    await user.click(screen.getByRole('button', { name: 'Add scores' }));
    const dialog = screen.getByRole('dialog');
    await user.type(within(dialog).getByLabelText('Experian'), '640');
    await user.type(within(dialog).getByLabelText('Source'), 'x');
    await user.click(within(dialog).getByRole('button', { name: 'Save scores' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Too big');
  });

  it('defaults the date to the viewer\'s local calendar date', () => {
    expect(localToday(new Date(2026, 1, 28, 22, 0))).toBe('2026-02-28');
  });
});
