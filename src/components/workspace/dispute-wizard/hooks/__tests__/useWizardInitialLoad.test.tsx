import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useWizardInitialLoad } from '@/components/workspace/dispute-wizard/hooks/useWizardInitialLoad';

const loaders = () => ({ fetchClients: vi.fn(), fetchReasonCodes: vi.fn(), fetchMethodologies: vi.fn() });
const originalFetch = global.fetch;

describe('useWizardInitialLoad prefill', () => {
  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('still runs the normal loads', () => {
    const load = loaders();
    renderHook(() => useWizardInitialLoad(load));
    expect(load.fetchClients).toHaveBeenCalledTimes(1);
    expect(load.fetchReasonCodes).toHaveBeenCalledTimes(1);
    expect(load.fetchMethodologies).toHaveBeenCalledTimes(1);
  });

  it('loads the cycle and applies it when it is still a draft', async () => {
    const cycle = { id: 'cy-1', status: 'draft', clientId: 'c-1', items: [{ negativeItemId: 'n-1', bureaus: ['experian'], reasonCode: 'not_mine', reasonText: 'Not mine', evidenceDocumentIds: [] }] };
    global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => cycle }) as never;
    const applyPrefill = vi.fn();
    renderHook(() => useWizardInitialLoad({ ...loaders(), prefill: { clientId: 'c-1', cycleId: 'cy-1' }, applyPrefill, onPrefillUnavailable: vi.fn() }));
    await waitFor(() => expect(applyPrefill).toHaveBeenCalledWith(cycle));
    expect(global.fetch).toHaveBeenCalledWith('/api/workspace/dispute-cycles/cy-1');
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it('reports an already used round list and does not apply it', async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ id: 'cy-1', status: 'ready', clientId: 'c-1', items: [] }) }) as never;
    const applyPrefill = vi.fn();
    const onPrefillUnavailable = vi.fn();
    renderHook(() => useWizardInitialLoad({ ...loaders(), prefill: { clientId: 'c-1', cycleId: 'cy-1' }, applyPrefill, onPrefillUnavailable }));
    await waitFor(() => expect(onPrefillUnavailable).toHaveBeenCalledWith('This round list was already used'));
    expect(applyPrefill).not.toHaveBeenCalled();
  });

  it('refuses a cycle that belongs to another client', async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ id: 'cy-1', status: 'draft', clientId: 'c-2', items: [] }) }) as never;
    const onPrefillUnavailable = vi.fn();
    const applyPrefill = vi.fn();
    renderHook(() => useWizardInitialLoad({ ...loaders(), prefill: { clientId: 'c-1', cycleId: 'cy-1' }, applyPrefill, onPrefillUnavailable }));
    await waitFor(() => expect(onPrefillUnavailable).toHaveBeenCalledWith('That round list belongs to a different client'));
    expect(applyPrefill).not.toHaveBeenCalled();
  });

  it('says so when the round list cannot be loaded', async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: false, status: 404, json: async () => ({ error: 'Not found' }) }) as never;
    const onPrefillUnavailable = vi.fn();
    const applyPrefill = vi.fn();
    renderHook(() => useWizardInitialLoad({ ...loaders(), prefill: { clientId: 'c-1', cycleId: 'cy-1' }, applyPrefill, onPrefillUnavailable }));
    await waitFor(() => expect(onPrefillUnavailable).toHaveBeenCalledWith('That round list could not be loaded'));
    expect(applyPrefill).not.toHaveBeenCalled();
  });

  it('fetches the cycle only once across re-renders', async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ id: 'cy-1', status: 'draft', clientId: 'c-1', items: [] }) }) as never;
    const applyPrefill = vi.fn();
    const { rerender } = renderHook(() => useWizardInitialLoad({ ...loaders(), prefill: { clientId: 'c-1', cycleId: 'cy-1' }, applyPrefill, onPrefillUnavailable: vi.fn() }));
    rerender();
    rerender();
    await waitFor(() => expect(applyPrefill).toHaveBeenCalledTimes(1));
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });
});
