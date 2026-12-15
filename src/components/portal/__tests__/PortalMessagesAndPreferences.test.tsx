import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import PortalMessages from '../PortalMessages';
import PortalNotificationPreferences from '../PortalNotificationPreferences';

const ok = (body: unknown, status = 200) => Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(body) });

describe('PortalMessages', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('lists threads, opens one, and replies through /api/portal/messages', async () => {
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return ok({ message_id: 'm-2' });
      if (url.includes('thread_id=t-1')) {
        return ok({
          thread: { id: 't-1', subject: 'Next round', status: 'open' },
          messages: [{ id: 'm-1', sender_type: 'admin', content: 'We sent your letters.', created_at: '2026-12-10T00:00:00.000Z' }],
        });
      }
      return ok({ threads: [{ id: 't-1', subject: 'Next round', status: 'open', last_message_at: '2026-12-10T00:00:00.000Z', unread_by_client: 1 }] });
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<PortalMessages />);

    await userEvent.click(await screen.findByRole('button', { name: /Next round/ }));
    expect(await screen.findByText('We sent your letters.')).toBeInTheDocument();

    await userEvent.type(screen.getByLabelText('Your reply'), 'Thank you');
    await userEvent.click(screen.getByRole('button', { name: 'Send reply' }));

    const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST');
    expect(post?.[0]).toBe('/api/portal/messages');
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({ thread_id: 't-1', content: 'Thank you' });
  });

  it('starts a new conversation with a subject and message', async () => {
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => (init?.method === 'POST' ? ok({ thread_id: 't-9', message_id: 'm-9' }, 201) : ok({ threads: [] })));
    vi.stubGlobal('fetch', fetchMock);
    render(<PortalMessages />);

    await userEvent.click(await screen.findByRole('button', { name: 'New message' }));
    await userEvent.type(screen.getByLabelText('Subject'), 'Question');
    await userEvent.type(screen.getByLabelText('Message'), 'When is the next round?');
    await userEvent.click(screen.getByRole('button', { name: 'Send message' }));

    const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST');
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({ subject: 'Question', content: 'When is the next round?' });
  });
});

describe('PortalNotificationPreferences', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('loads and saves preferences through /api/portal/notification-preferences', async () => {
    const prefs = { email_enabled: true, messaging_emails: true, dispute_updates: true, progress_reports: true, marketing_emails: false, preferred_frequency: 'immediate' };
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => ok({ preferences: init?.method === 'PUT' ? { ...prefs, ...JSON.parse(String(init.body)) } : prefs }));
    vi.stubGlobal('fetch', fetchMock);
    render(<PortalNotificationPreferences />);

    await userEvent.click(await screen.findByLabelText('Progress reports'));
    await userEvent.selectOptions(screen.getByLabelText('How often'), 'weekly');
    await userEvent.click(screen.getByRole('button', { name: 'Save preferences' }));

    const put = fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT');
    expect(JSON.parse(String(put?.[1]?.body))).toMatchObject({ progress_reports: false, preferred_frequency: 'weekly' });
    expect(await screen.findByRole('status')).toHaveTextContent('Saved');
  });
});
