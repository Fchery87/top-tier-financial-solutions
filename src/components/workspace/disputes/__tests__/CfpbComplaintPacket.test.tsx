import { afterEach, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CfpbComplaintPacket } from '../CfpbComplaintPacket';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

afterEach(() => vi.unstubAllGlobals());

it('labels the findings list as for staff only, apart from what the client files', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ packet: { narrative: 'My name is Jane Sample.', timeline: [], findings: [{ bureau: 'experian', text: 'An invented finding.' }] } }))));

  render(<CfpbComplaintPacket disputeId="d-1" />);

  expect(await screen.findByRole('heading', { name: 'For staff only: findings quoted in the narrative' })).toBeInTheDocument();
  expect(screen.getByText(/Do not copy this list or this heading into the complaint/)).toBeInTheDocument();
  expect(screen.queryByText(/Objective Findings/)).not.toBeInTheDocument();
});
