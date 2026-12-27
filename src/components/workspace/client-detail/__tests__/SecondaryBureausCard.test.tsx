import * as React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import { SecondaryBureausCard } from '../SecondaryBureausCard';

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

const IDS = ['lexisnexis', 'innovis', 'sagestream', 'ars', 'corelogic', 'chexsystems', 'ews'];
const bureaus = IDS.map((id) => ({ id: id as 'ars', name: `Agency ${id}`, address: `Agency ${id}\nPO Box 1\nAllen, TX 75013`, phone: '', online_dispute: '', optOutLetter: true }));
const saved = {
  bureau: 'ars', freeze_status: 'active', opt_out_requested: true, notes: 'Phoned',
  requested_at: '2026-10-01T16:00:00.000Z', confirmed_at: '2026-10-09T16:00:00.000Z',
};

const originalFetch = global.fetch;
const fetchMock = vi.fn();
const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body, blob: async () => new Blob(['%PDF-']) });
const failure = (body: unknown, status = 409) => ({ ok: false, status, json: async () => body });

const row = (name: string) => within(screen.getByRole('listitem', { name: `Agency ${name}` }));

beforeEach(() => {
  fetchMock.mockReset().mockResolvedValue(ok({ freezes: [saved] }));
  global.fetch = fetchMock as never;
  URL.createObjectURL = vi.fn(() => 'blob:letter');
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
});
afterEach(() => { global.fetch = originalFetch; vi.restoreAllMocks(); });

describe('SecondaryBureausCard', () => {
  it('shows all seven agencies with address, status, opt-out, dates and notes', async () => {
    render(<SecondaryBureausCard clientId="c-1" bureaus={bureaus} canWrite />);
    expect(screen.getByRole('status')).toHaveTextContent('Loading');

    expect(await screen.findAllByRole('listitem')).toHaveLength(7);
    const ars = row('ars');
    expect(ars.getByText(/PO Box 1/)).toBeInTheDocument();
    expect(ars.getByLabelText('Freeze status')).toHaveValue('active');
    expect(ars.getByLabelText('Opt-out requested')).toBeChecked();
    expect(ars.getByLabelText('Notes')).toHaveValue('Phoned');
    expect(ars.getByText('Freeze requested: Oct 1, 2026')).toBeInTheDocument();
    expect(ars.getByText('Freeze confirmed: Oct 9, 2026')).toBeInTheDocument();
    expect(row('ews').getByText('Requested: Not yet')).toBeInTheDocument();
    expect(row('ews').getByLabelText('Freeze status')).toHaveValue('not_requested');
    expect(ars.getByRole('link', { name: 'Start factual dispute with Agency ars' }))
      .toHaveAttribute('href', '/workspace/disputes/wizard?client=c-1&bureau=ars');
  });

  it('says an opt-out was requested, and that a date was not recorded', async () => {
    fetchMock.mockResolvedValue(ok({ freezes: [
      { ...saved, freeze_status: 'not_requested', opt_out_requested: true, requested_at: '2026-10-01T16:00:00.000Z', confirmed_at: null },
      { ...saved, bureau: 'ews', freeze_status: 'requested', opt_out_requested: false, requested_at: null, confirmed_at: null },
    ] }));
    render(<SecondaryBureausCard clientId="c-1" bureaus={bureaus} canWrite />);
    await screen.findAllByRole('listitem');

    expect(row('ars').getByText('Opt-out requested: Oct 1, 2026')).toBeInTheDocument();
    expect(row('ews').getByText('Freeze requested: Date not recorded')).toBeInTheDocument();
  });

  it('saves only what changed and locks the row while saving', async () => {
    render(<SecondaryBureausCard clientId="c-1" bureaus={bureaus} canWrite />);
    await screen.findAllByRole('listitem');
    const ews = row('ews');
    const save = ews.getByRole('button', { name: 'Save Agency ews' });
    expect(save).toBeDisabled();

    let finish: (value: unknown) => void = () => {};
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    fireEvent.change(ews.getByLabelText('Freeze status'), { target: { value: 'requested' } });
    fireEvent.click(save);

    expect(ews.getByLabelText('Freeze status')).toBeDisabled();
    expect(ews.getByLabelText('Notes')).toBeDisabled();
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ bureau: 'ews', freeze_status: 'requested', expected_updated_at: null });
    finish(ok({ freeze: { bureau: 'ews', freeze_status: 'requested', opt_out_requested: false, notes: null, requested_at: '2026-12-22T16:00:00.000Z', confirmed_at: null } }));

    expect(await ews.findByText('Freeze requested: Dec 22, 2026')).toBeInTheDocument();
    expect(ews.getByRole('button', { name: 'Save Agency ews' })).toBeDisabled();
  });

  it('keeps the typed values and reports a failed save', async () => {
    render(<SecondaryBureausCard clientId="c-1" bureaus={bureaus} canWrite />);
    await screen.findAllByRole('listitem');
    fetchMock.mockResolvedValueOnce(failure({ error: 'Nope' }, 500));
    fireEvent.change(row('ews').getByLabelText('Notes'), { target: { value: 'typed' } });
    fireEvent.click(row('ews').getByRole('button', { name: 'Save Agency ews' }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Nope'));
    expect(row('ews').getByLabelText('Notes')).toHaveValue('typed');
  });

  it('is read-only without disputes:write', async () => {
    render(<SecondaryBureausCard clientId="c-1" bureaus={bureaus} canWrite={false} />);
    await screen.findAllByRole('listitem');
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
    expect(row('ars').getByText('Freeze status: Active')).toBeInTheDocument();
    expect(row('ars').getByText('Opt-out: Requested')).toBeInTheDocument();
    expect(row('ars').getByText('Notes: Phoned')).toBeInTheDocument();
  });

  it('offers a retry when the statuses cannot be loaded, and shows no editable rows', async () => {
    fetchMock.mockResolvedValueOnce(failure({ error: 'x' }, 500));
    render(<SecondaryBureausCard clientId="c-1" bureaus={bureaus} canWrite />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load');
    expect(screen.queryAllByRole('listitem')).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findAllByRole('listitem')).toHaveLength(7);
  });

  it('downloads a letter without saving anything', async () => {
    render(<SecondaryBureausCard clientId="c-1" bureaus={bureaus} canWrite />);
    await screen.findAllByRole('listitem');
    fireEvent.click(row('ars').getByRole('button', { name: 'Download opt-out letter for Agency ars' }));

    await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalled());
    expect(fetchMock.mock.calls[1]).toEqual(['/api/workspace/clients/c-1/secondary-bureau-freezes/letter?bureau=ars&type=opt_out']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('says a saved note cannot be read, keeps it by default, and clears it only when asked', async () => {
    fetchMock.mockResolvedValue(ok({ freezes: [{ ...saved, notes: null, notes_unreadable: true }] }));
    render(<SecondaryBureausCard clientId="c-1" bureaus={bureaus} canWrite />);
    await screen.findAllByRole('listitem');
    fetchMock.mockResolvedValueOnce(ok({ freeze: { ...saved, freeze_status: 'lifted', notes: null, notes_unreadable: true } }))
      .mockResolvedValueOnce(ok({ freeze: { ...saved, freeze_status: 'lifted', notes: null, notes_unreadable: false } }));
    const ars = row('ars');
    expect(ars.getByLabelText('Notes')).toHaveAccessibleDescription(/could not be read/);
    expect(row('ews').queryByText(/could not be read/)).not.toBeInTheDocument();
    const sent = () => JSON.parse((fetchMock.mock.calls.at(-1)![1] as { body: string }).body);

    fireEvent.change(ars.getByLabelText('Freeze status'), { target: { value: 'lifted' } });
    fireEvent.click(ars.getByRole('button', { name: 'Save Agency ars' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(sent()).not.toHaveProperty('notes');

    await waitFor(() => expect(ars.getByLabelText('Clear saved note')).toBeEnabled());
    fireEvent.click(ars.getByLabelText('Clear saved note'));
    fireEvent.click(ars.getByRole('button', { name: 'Save Agency ars' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(sent()).toHaveProperty('notes', null);
    await waitFor(() => expect(ars.queryByText(/could not be read/)).not.toBeInTheDocument());
    expect(ars.getByRole('button', { name: 'Save Agency ars' })).toBeDisabled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('tells a read-only viewer that a saved note cannot be read', async () => {
    fetchMock.mockResolvedValue(ok({ freezes: [{ ...saved, notes: null, notes_unreadable: true }] }));
    render(<SecondaryBureausCard clientId="c-1" bureaus={bureaus} canWrite={false} />);
    await screen.findAllByRole('listitem');
    expect(row('ars').getByText('The saved note could not be read.')).toBeInTheDocument();
  });

  it('says why a letter cannot be downloaded', async () => {
    render(<SecondaryBureausCard clientId="c-1" bureaus={bureaus} canWrite />);
    await screen.findAllByRole('listitem');
    fetchMock.mockResolvedValueOnce(failure({ error: 'Client address is required before generating a letter', code: 'LETTER_IDENTITY_INCOMPLETE' }));
    fireEvent.click(row('ars').getByRole('button', { name: 'Download freeze letter for Agency ars' }));

    expect(await row('ars').findByRole('alert')).toHaveTextContent('Client address is required');
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });
});

describe('SecondaryBureausCard letters and stale saves', () => {
  it('offers an opt-out letter only where the wording is confirmed', async () => {
    render(<SecondaryBureausCard clientId="c-1" bureaus={bureaus.map((bureau) => ({ ...bureau, optOutLetter: bureau.id === ('innovis' as string) }))} canWrite />);
    await screen.findAllByRole('listitem');
    expect(row('innovis').getByRole('button', { name: 'Download opt-out letter for Agency innovis' })).toBeInTheDocument();
    expect(row('ars').queryByRole('button', { name: 'Download opt-out letter for Agency ars' })).toBeNull();
    expect(row('ars').getByText('Opt-out wording not confirmed for this agency')).toBeInTheDocument();
    expect(row('ars').getByLabelText('Opt-out requested')).toBeEnabled();
    expect(screen.getByText(/enclose no ID or proof of address/)).toBeInTheDocument();
  });

  it('sends the version it was based on, and keeps nothing quiet when that is stale', async () => {
    const current = { ...saved, updated_at: '2026-10-09T16:00:00.000Z' };
    fetchMock.mockResolvedValue(ok({ freezes: [current] }));
    render(<SecondaryBureausCard clientId="c-1" bureaus={bureaus} canWrite />);
    await screen.findAllByRole('listitem');
    const ars = row('ars');
    fireEvent.change(ars.getByLabelText('Notes'), { target: { value: 'Mine' } });
    fetchMock.mockResolvedValueOnce(failure({ error: 'Someone else saved this agency first. Your change was not saved.', code: 'STALE_VERSION' }))
      .mockResolvedValueOnce(ok({ freezes: [{ ...current, notes: 'Theirs', updated_at: '2026-10-10T16:00:00.000Z' }] }));
    fireEvent.click(ars.getByRole('button', { name: 'Save Agency ars' }));

    expect(await ars.findByRole('alert')).toHaveTextContent('was not saved');
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toMatchObject({ expected_updated_at: current.updated_at });
    expect(ars.getByLabelText('Notes')).toHaveValue('Mine');
    fireEvent.click(ars.getByRole('button', { name: 'Load the latest' }));
    await waitFor(() => expect(ars.getByLabelText('Notes')).toHaveValue('Theirs'));
    expect(ars.queryByRole('alert')).toBeNull();
  });
});
