import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { PacketDownload } from '../PacketDownload';

vi.mock('sonner', () => ({ toast: { error: vi.fn() } }));

beforeEach(() => {
  URL.createObjectURL = vi.fn(() => 'blob:packet');
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it.each([
  ['1', '1 letter to a creditor or collector is not in this PDF. Copy its text and mail it separately.'],
  ['2', '2 letters to creditors or collectors are not in this PDF. Copy the text of each and mail it separately.'],
])('says which letters are not in this PDF (%s)', async (leftOut, notice) => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('%PDF-', { headers: { 'content-type': 'application/pdf', 'x-company-letters-left-out': leftOut } })));
  render(<PacketDownload target={{ cycleId: 'cycle-1', ids: [] }} />);

  fireEvent.click(screen.getByRole('button', { name: 'Download Round PDF Bundle' }));

  expect(await screen.findByRole('status')).toHaveTextContent(notice);
});

it('shows the stale history answer message instead of generic letter fallback', async () => {
  const staleMessage = 'The dispute history this letter relies on has changed since it was written. Check the latest dispute of this item: record its response if one arrived, or wait for its deadline. Then generate the letter again.';
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
    dispute_id: 'd1',
    code: 'STALE_HISTORY_ANSWER',
    message: staleMessage,
    error: staleMessage,
    issues: [{ dispute_id: 'd1', code: 'STALE_HISTORY_ANSWER', message: staleMessage }],
  }), { status: 409, headers: { 'content-type': 'application/json' } })));
  render(<PacketDownload target={{ disputeId: 'd1' }} />);

  fireEvent.click(screen.getByRole('button', { name: 'Download PDF Packet' }));

  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent(staleMessage);
  expect(alert).not.toHaveTextContent('Check the saved letter and mailing address.');
});
