import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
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

describe('PortalMessages resilience', () => {
  afterEach(() => vi.unstubAllGlobals());

  const list = {
    threads: [
      { id: 't-a', subject: 'Thread A', status: 'open', last_message_at: null, unread_by_client: 0 },
      { id: 't-b', subject: 'Thread B', status: 'open', last_message_at: null, unread_by_client: 0 },
    ],
  };
  const detail = (id: string, text: string) => ({ thread: { id, subject: `Thread ${id.slice(-1).toUpperCase()}`, status: 'open' }, messages: [{ id: `m-${id}`, sender_type: 'admin', content: text, created_at: null }] });

  it('shows an error and allows another attempt when the conversation request rejects', async () => {
    let attempts = 0;
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url.includes('thread_id=t-a')) {
        attempts += 1;
        return attempts === 1 ? Promise.reject(new TypeError('network down')) : ok(detail('t-a', 'Recovered text'));
      }
      return ok(list);
    }));
    render(<PortalMessages />);

    await userEvent.click(await screen.findByRole('button', { name: /Thread A/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('We could not open this conversation');
    await userEvent.click(screen.getByRole('button', { name: /Thread A/ }));
    expect(await screen.findByText('Recovered text')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('ignores a slower response from an earlier selection', async () => {
    const resolvers: Record<string, (value: unknown) => void> = {};
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      const match = /thread_id=(t-[ab])/.exec(url);
      if (match) return new Promise((resolve) => { resolvers[match[1]] = resolve; });
      return ok(list);
    }));
    render(<PortalMessages />);

    await userEvent.click(await screen.findByRole('button', { name: /Thread A/ }));
    await userEvent.click(screen.getByRole('button', { name: /Thread B/ }));
    resolvers['t-b'](await ok(detail('t-b', 'Text for B')));
    expect(await screen.findByText('Text for B')).toBeInTheDocument();
    resolvers['t-a'](await ok(detail('t-a', 'Text for A')));

    await waitFor(() => expect(screen.queryByText('Text for A')).not.toBeInTheDocument());
    expect(screen.getByText('Text for B')).toBeInTheDocument();
  });

  it('ignores a conversation that arrives after the composer was opened', async () => {
    let resolveA: (value: unknown) => void = () => {};
    vi.stubGlobal('fetch', vi.fn((url: string) => (url.includes('thread_id=t-a') ? new Promise((resolve) => { resolveA = resolve; }) : ok(list))));
    render(<PortalMessages />);

    await userEvent.click(await screen.findByRole('button', { name: /Thread A/ }));
    await userEvent.click(screen.getByRole('button', { name: 'New message' }));
    resolveA(await ok(detail('t-a', 'Late text')));

    expect(await screen.findByLabelText('Subject')).toBeInTheDocument();
    expect(screen.queryByText('Late text')).not.toBeInTheDocument();
  });

  it('locks the reply and new-message fields while a send is pending so no edit is lost', async () => {
    let finishPost: (value: unknown) => void = () => {};
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return new Promise((resolve) => { finishPost = resolve; });
      if (url.includes('thread_id=t-a')) return ok(detail('t-a', 'Hello'));
      return ok(list);
    }));
    render(<PortalMessages />);

    await userEvent.click(await screen.findByRole('button', { name: /Thread A/ }));
    await userEvent.type(await screen.findByLabelText('Your reply'), 'First draft');
    await userEvent.click(screen.getByRole('button', { name: 'Send reply' }));

    const reply = screen.getByLabelText('Your reply');
    expect(reply).toHaveAttribute('readonly');
    await userEvent.type(reply, ' extra');
    expect(reply).toHaveValue('First draft');

    finishPost(await ok({ message_id: 'm-2' }));
    await waitFor(() => expect(screen.getByLabelText('Your reply')).toHaveValue(''));
    expect(screen.getByLabelText('Your reply')).not.toHaveAttribute('readonly');
  });

  it('keeps the draft when the send fails', async () => {
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return ok({ error: 'Too many messages' }, 429);
      return ok(url.includes('thread_id') ? detail('t-a', 'Hello') : list);
    }));
    render(<PortalMessages />);

    await userEvent.click(await screen.findByRole('button', { name: /Thread A/ }));
    await userEvent.type(await screen.findByLabelText('Your reply'), 'Keep me');
    await userEvent.click(screen.getByRole('button', { name: 'Send reply' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Too many messages');
    expect(screen.getByLabelText('Your reply')).toHaveValue('Keep me');
  });

  it('renders a list load failure outside the panel that is hidden on mobile', async () => {
    vi.stubGlobal('fetch', vi.fn(() => ok({}, 500)));
    render(<PortalMessages />);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('We could not load your messages');
    expect(alert.closest('.hidden')).toBeNull();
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
