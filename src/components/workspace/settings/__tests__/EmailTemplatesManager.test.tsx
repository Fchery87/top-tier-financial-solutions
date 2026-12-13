import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { toast } from 'sonner';
import { EmailTemplatesManager } from '@/components/workspace/settings/EmailTemplatesManager';

const template = {
  id: 'tpl-1',
  name: 'Document rejected',
  trigger_type: 'document_rejected',
  subject: 'We need a new copy',
  html_content: '<p>Hello</p>',
  text_content: 'Hello',
  variables: ['firstName'],
  is_active: true,
  created_at: '2026-01-01T00:00:00.000Z',
};

const rule = {
  id: 'rule-1',
  template_id: 'tpl-1',
  template_name: 'Document rejected',
  trigger_type: 'document_rejected',
  delay_minutes: 0,
  is_active: true,
};

type Handler = (url: string, init?: RequestInit) => { status?: number; body: unknown };

function mockFetch(handler: Handler) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const { status = 200, body } = handler(String(input), init);
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function defaultHandler(url: string, init?: RequestInit) {
  const method = init?.method ?? 'GET';
  if (url === '/api/workspace/email-templates' && method === 'GET') return { body: { templates: [template] } };
  if (url === '/api/workspace/email-automation-rules' && method === 'GET') return { body: { rules: [rule] } };
  if (url === '/api/workspace/email-templates' && method === 'POST') return { status: 201, body: { template: { ...template, id: 'tpl-2' } } };
  if (url === '/api/workspace/email-templates/tpl-1' && method === 'PATCH') return { body: { template } };
  if (url === '/api/workspace/email-automation-rules/rule-1' && method === 'PATCH') return { body: { rule: { ...rule, is_active: false } } };
  return { status: 404, body: { error: 'not found' } };
}

describe('EmailTemplatesManager', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('creates a template through the Create Template dialog', async () => {
    const fetchMock = mockFetch(defaultHandler);
    render(<EmailTemplatesManager />);
    await screen.findAllByText('Document rejected');

    fireEvent.click(screen.getByRole('button', { name: /create template/i }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Request reminder' } });
    fireEvent.change(within(dialog).getByLabelText('Trigger'), { target: { value: 'request_reminder' } });
    fireEvent.change(within(dialog).getByLabelText('Subject'), { target: { value: 'A reminder' } });
    fireEvent.change(within(dialog).getByLabelText('HTML content'), { target: { value: '<p>Reminder</p>' } });
    fireEvent.change(within(dialog).getByLabelText('Variables (comma separated)'), { target: { value: 'firstName, dueDate' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /save template/i }));

    await waitFor(() => {
      const post = fetchMock.mock.calls.find(([url, init]) => url === '/api/workspace/email-templates' && init?.method === 'POST');
      expect(post).toBeDefined();
      expect(JSON.parse(String(post![1]!.body))).toMatchObject({
        name: 'Request reminder',
        trigger_type: 'request_reminder',
        subject: 'A reminder',
        html_content: '<p>Reminder</p>',
        variables: ['firstName', 'dueDate'],
      });
    });
    expect(toast.success).toHaveBeenCalled();
  });

  it('edits a template through the Edit Template dialog', async () => {
    const fetchMock = mockFetch(defaultHandler);
    render(<EmailTemplatesManager />);
    await screen.findAllByText('Document rejected');

    fireEvent.click(screen.getByRole('button', { name: /edit document rejected/i }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByLabelText('Subject')).toHaveValue('We need a new copy');
    fireEvent.change(within(dialog).getByLabelText('Subject'), { target: { value: 'Please re-upload' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /save template/i }));

    await waitFor(() => {
      const patch = fetchMock.mock.calls.find(([url, init]) => url === '/api/workspace/email-templates/tpl-1' && init?.method === 'PATCH');
      expect(patch).toBeDefined();
      expect(JSON.parse(String(patch![1]!.body))).toMatchObject({ subject: 'Please re-upload' });
    });
  });

  it('toggles an automation rule', async () => {
    const fetchMock = mockFetch(defaultHandler);
    render(<EmailTemplatesManager />);

    const toggle = await screen.findByRole('switch', { name: /document rejected automation/i });
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(toggle);

    await waitFor(() => {
      const patch = fetchMock.mock.calls.find(([url, init]) => url === '/api/workspace/email-automation-rules/rule-1' && init?.method === 'PATCH');
      expect(patch).toBeDefined();
      expect(JSON.parse(String(patch![1]!.body))).toEqual({ is_active: false });
    });
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'false'));
  });

  it('lists the operational triggers that have no rule yet', async () => {
    mockFetch(defaultHandler);
    render(<EmailTemplatesManager />);
    await screen.findAllByText('Document rejected');

    for (const label of ['Request Reminder', 'Invoice Issued', 'Payment Settled', 'Payment Returned']) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }
  });

  it('surfaces a refused save as an error toast', async () => {
    mockFetch((url, init) => {
      if (url === '/api/workspace/email-templates' && init?.method === 'POST') return { status: 403, body: { error: 'Forbidden' } };
      return defaultHandler(url, init);
    });
    render(<EmailTemplatesManager />);
    await screen.findAllByText('Document rejected');

    fireEvent.click(screen.getByRole('button', { name: /create template/i }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'X' } });
    fireEvent.change(within(dialog).getByLabelText('Subject'), { target: { value: 'X' } });
    fireEvent.change(within(dialog).getByLabelText('HTML content'), { target: { value: 'X' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /save template/i }));

    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });
});
