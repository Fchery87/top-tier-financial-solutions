import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FeeScheduleEditor } from '@/components/admin/FeeScheduleEditor';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const schedules = [
  { id: 's3', name: 'Spring', version: 3, status: 'draft', activatedAt: null, prices: { deletion: { other: 9000 } } },
  { id: 's2', name: 'Standard', version: 2, status: 'active', activatedAt: '2026-02-01T00:00:00.000Z', prices: { deletion: { collection: 15000, other: 10000 }, credit_audit: 7500 } },
  { id: 's1', name: 'Old', version: 1, status: 'retired', activatedAt: '2026-01-01T00:00:00.000Z', prices: { deletion: { other: 5000 } } },
];

type Call = [string, RequestInit | undefined];
const calls = () => (global.fetch as ReturnType<typeof vi.fn>).mock.calls as unknown as Call[];

function mockFetch(overrides: (url: string, init?: RequestInit) => Response | undefined = () => undefined) {
  global.fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const custom = overrides(url, init);
    if (custom) return custom;
    if (!init?.method || init.method === 'GET') return new Response(JSON.stringify({ schedules }), { status: 200 });
    return new Response(JSON.stringify({ ok: true, id: 'new', version: 4 }), { status: 200 });
  }) as never;
}

describe('FeeScheduleEditor', () => {
  beforeEach(() => mockFetch());

  it('lists versions with status badges', async () => {
    render(<FeeScheduleEditor />);
    expect(await screen.findByText('Version 3')).toBeInTheDocument();
    expect(screen.getByText('Draft')).toBeInTheDocument();
    expect(screen.getByText('Active')).toBeInTheDocument();
    expect(screen.getByText('Retired')).toBeInTheDocument();
  });

  it('renders nothing when the viewer lacks billing:system', async () => {
    mockFetch(() => new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 }));
    const { container } = render(<FeeScheduleEditor />);
    await waitFor(() => expect(global.fetch).toHaveBeenCalled());
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it('opens a new version prefilled with the active prices and saves integer cents', async () => {
    render(<FeeScheduleEditor />);
    await userEvent.click(await screen.findByRole('button', { name: 'New version' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByLabelText('Collection (per bureau)')).toHaveValue('150.00');
    expect(within(dialog).getByLabelText('Any other item (per bureau)')).toHaveValue('100.00');
    expect(within(dialog).getByLabelText('Credit audit')).toHaveValue('75.00');
    const collection = within(dialog).getByLabelText('Collection (per bureau)');
    await userEvent.clear(collection);
    await userEvent.type(collection, '175.50');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save draft' }));
    await waitFor(() => expect(calls().some(([, init]) => init?.method === 'POST')).toBe(true));
    const [url, init] = calls().find(([, i]) => i?.method === 'POST')!;
    expect(url).toBe('/api/workspace/billing/fee-schedules');
    expect(JSON.parse(init!.body as string).prices).toEqual({ deletion: { collection: 17550, other: 10000 }, credit_audit: 7500 });
  });

  it('disables save until "Any other item" has a price', async () => {
    render(<FeeScheduleEditor />);
    await userEvent.click(await screen.findByRole('button', { name: 'New version' }));
    const dialog = screen.getByRole('dialog');
    const other = within(dialog).getByLabelText('Any other item (per bureau)');
    await userEvent.clear(other);
    expect(within(dialog).getByRole('button', { name: 'Save draft' })).toBeDisabled();
    await userEvent.type(other, '90');
    expect(within(dialog).getByRole('button', { name: 'Save draft' })).toBeEnabled();
  });

  it('rejects zero, negative and over-precise amounts without calling the server', async () => {
    render(<FeeScheduleEditor />);
    await userEvent.click(await screen.findByRole('button', { name: 'New version' }));
    const dialog = screen.getByRole('dialog');
    const collection = within(dialog).getByLabelText('Collection (per bureau)');
    for (const bad of ['0', '-5', '12.345', 'abc']) {
      await userEvent.clear(collection);
      await userEvent.type(collection, bad);
      await userEvent.click(within(dialog).getByRole('button', { name: 'Save draft' }));
      expect(await within(dialog).findByRole('alert')).toHaveTextContent(/dollar amount above zero/i);
    }
    expect(calls().some(([, init]) => init?.method === 'POST')).toBe(false);
  });

  it('edits a draft with PUT', async () => {
    render(<FeeScheduleEditor />);
    await userEvent.click(await screen.findByRole('button', { name: 'Edit draft' }));
    const dialog = screen.getByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save draft' }));
    await waitFor(() => expect(calls().some(([, init]) => init?.method === 'PUT')).toBe(true));
    expect(calls().find(([, i]) => i?.method === 'PUT')![0]).toBe('/api/workspace/billing/fee-schedules/s3');
  });

  it('asks for confirmation in an in-page dialog before activating', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm');
    render(<FeeScheduleEditor />);
    await userEvent.click(await screen.findByRole('button', { name: 'Activate' }));
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('Clients who already signed keep their prices.');
    expect(calls().some(([, init]) => init?.method === 'POST')).toBe(false);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Activate version 3' }));
    await waitFor(() => expect(calls().some(([, init]) => init?.method === 'POST')).toBe(true));
    const [url, init] = calls().find(([, i]) => i?.method === 'POST')!;
    expect(url).toBe('/api/workspace/billing/fee-schedules/s3');
    expect(JSON.parse(init!.body as string)).toEqual({ action: 'activate' });
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  it('shows a plain message for an activation conflict', async () => {
    mockFetch((url, init) => (init?.method === 'POST' ? new Response(JSON.stringify({ code: 'ACTIVATION_CONFLICT', error: 'x' }), { status: 409 }) : undefined));
    render(<FeeScheduleEditor />);
    await userEvent.click(await screen.findByRole('button', { name: 'Activate' }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Activate version 3' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/activated at the same time/i);
  });
});
