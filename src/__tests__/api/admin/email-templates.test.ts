import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const selectResults = vi.hoisted(() => [] as unknown[][]);
const inserted = vi.hoisted(() => [] as unknown[]);
const updated = vi.hoisted(() => [] as unknown[]);
const dbMock = vi.hoisted(() => ({
  select: vi.fn(),
  transaction: vi.fn(),
}));
const txSelectResults = vi.hoisted(() => [] as unknown[][]);
const txMock = vi.hoisted(() => ({
  select: vi.fn(() => ({
    from: vi.fn(() => ({
      where: vi.fn(() => ({ limit: vi.fn(() => Promise.resolve(txSelectResults.shift() ?? [])) })),
    })),
  })),
  insert: vi.fn(() => ({
    values: vi.fn((values: unknown) => {
      inserted.push(values);
      return Promise.resolve(undefined);
    }),
  })),
  update: vi.fn(() => ({
    set: vi.fn((values: unknown) => {
      updated.push(values);
      return { where: vi.fn().mockResolvedValue(undefined) };
    }),
  })),
}));
const requireCapabilityMock = vi.hoisted(() => vi.fn());
const recordAdminActivityMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/admin-activity', () => ({ recordAdminActivity: recordAdminActivityMock }));

function selectBuilder(result: unknown[]) {
  const builder: Record<string, unknown> = {};
  builder.where = vi.fn(() => builder);
  builder.innerJoin = vi.fn(() => builder);
  builder.leftJoin = vi.fn(() => builder);
  builder.limit = vi.fn(() => Promise.resolve(result));
  builder.orderBy = vi.fn(() => Promise.resolve(result));
  return { from: vi.fn(() => builder) };
}

function templateRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'tpl-1',
    name: 'Document rejected',
    triggerType: 'document_rejected',
    subject: 'We need a new copy',
    htmlContent: '<p>Hello {{firstName}}</p>',
    textContent: 'Hello {{firstName}}',
    variables: JSON.stringify(['firstName']),
    isActive: true,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

function jsonRequest(url: string, method: string, body: unknown) {
  return new NextRequest(url, { method, body: typeof body === 'string' ? body : JSON.stringify(body) });
}

const params = (id: string) => ({ params: Promise.resolve({ id }) });

const ADMIN = { id: 'admin-1', email: 'admin@example.com', role: 'admin' };

describe('email templates API', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    txSelectResults.length = 0;
    txMock.select.mockImplementation(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({ limit: vi.fn(() => Promise.resolve(txSelectResults.shift() ?? [])) })),
      })),
    }) as never);
    selectResults.length = 0;
    inserted.length = 0;
    updated.length = 0;
    requireCapabilityMock.mockResolvedValue(ADMIN);
    dbMock.select.mockImplementation(() => selectBuilder(selectResults.shift() || []));
    dbMock.transaction.mockImplementation(async (callback: (tx: typeof txMock) => Promise<unknown>) => callback(txMock));
    txMock.insert.mockImplementation(() => ({
      values: vi.fn((values: unknown) => {
        inserted.push(values);
        return Promise.resolve(undefined);
      }),
    }));
    txMock.update.mockImplementation(() => ({
      set: vi.fn((values: unknown) => {
        updated.push(values);
        return { where: vi.fn().mockResolvedValue(undefined) };
      }),
    }));
  });

  it('creates a template for an admin with settings:write', async () => {
    selectResults.push([templateRow({ id: 'new-id' })]);
    const { POST } = await import('@/app/api/workspace/email-templates/route');

    const response = await POST(jsonRequest('http://localhost/api/workspace/email-templates', 'POST', {
      name: 'Document rejected',
      trigger_type: 'document_rejected',
      subject: 'We need a new copy',
      html_content: '<p>Hello {{firstName}}</p>',
      text_content: 'Hello {{firstName}}',
      variables: ['firstName'],
    }));

    expect(response.status).toBe(201);
    expect(requireCapabilityMock).toHaveBeenCalledWith('settings:write');
    expect(inserted[0]).toMatchObject({
      name: 'Document rejected',
      triggerType: 'document_rejected',
      variables: JSON.stringify(['firstName']),
      isActive: true,
    });
    expect(recordAdminActivityMock).toHaveBeenCalledWith(txMock, expect.objectContaining({ action: 'email_template.created' }));
  });

  it('refuses to create a template without settings:write', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const { POST } = await import('@/app/api/workspace/email-templates/route');

    const response = await POST(jsonRequest('http://localhost/api/workspace/email-templates', 'POST', {
      name: 'x', trigger_type: 'welcome', subject: 'x', html_content: 'x',
    }));

    expect(response.status).toBe(403);
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('rejects an unknown trigger type', async () => {
    const { POST } = await import('@/app/api/workspace/email-templates/route');

    const response = await POST(jsonRequest('http://localhost/api/workspace/email-templates', 'POST', {
      name: 'x', trigger_type: 'not_a_trigger', subject: 'x', html_content: 'x',
    }));

    expect(response.status).toBe(400);
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('rejects malformed JSON', async () => {
    const { POST } = await import('@/app/api/workspace/email-templates/route');

    const response = await POST(jsonRequest('http://localhost/api/workspace/email-templates', 'POST', '{nope'));

    expect(response.status).toBe(400);
  });

  it('edits an existing template', async () => {
    selectResults.push([templateRow()], [templateRow({ subject: 'Updated' })]);
    const { PATCH } = await import('@/app/api/workspace/email-templates/[id]/route');

    const response = await PATCH(
      jsonRequest('http://localhost/api/workspace/email-templates/tpl-1', 'PATCH', { subject: 'Updated', is_active: false }),
      params('tpl-1'),
    );

    expect(response.status).toBe(200);
    expect(requireCapabilityMock).toHaveBeenCalledWith('settings:write');
    expect(updated[0]).toMatchObject({ subject: 'Updated', isActive: false });
    const body = await response.json();
    expect(body.template.subject).toBe('Updated');
  });

  it('moves the automation rules of the template to the new trigger in the same transaction', async () => {
    selectResults.push([templateRow()], [templateRow({ triggerType: 'welcome' })]);
    const { PATCH } = await import('@/app/api/workspace/email-templates/[id]/route');

    const response = await PATCH(
      jsonRequest('http://localhost/api/workspace/email-templates/tpl-1', 'PATCH', { trigger_type: 'welcome' }),
      params('tpl-1'),
    );

    expect(response.status).toBe(200);
    expect(dbMock.transaction).toHaveBeenCalledTimes(1);
    expect(txMock.update).toHaveBeenCalledTimes(2);
    expect(updated[0]).toMatchObject({ triggerType: 'welcome' });
    expect(updated[1]).toMatchObject({ triggerType: 'welcome' });
  });

  it('does not touch automation rules when the trigger is unchanged', async () => {
    selectResults.push([templateRow()], [templateRow({ subject: 'Updated' })]);
    const { PATCH } = await import('@/app/api/workspace/email-templates/[id]/route');

    await PATCH(
      jsonRequest('http://localhost/api/workspace/email-templates/tpl-1', 'PATCH', { subject: 'Updated' }),
      params('tpl-1'),
    );

    expect(txMock.update).toHaveBeenCalledTimes(1);
  });

  it('returns 404 when editing a missing template', async () => {
    selectResults.push([]);
    const { PATCH } = await import('@/app/api/workspace/email-templates/[id]/route');

    const response = await PATCH(
      jsonRequest('http://localhost/api/workspace/email-templates/missing', 'PATCH', { subject: 'x' }),
      params('missing'),
    );

    expect(response.status).toBe(404);
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('refuses to edit without settings:write', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const { PATCH } = await import('@/app/api/workspace/email-templates/[id]/route');

    const response = await PATCH(
      jsonRequest('http://localhost/api/workspace/email-templates/tpl-1', 'PATCH', { subject: 'x' }),
      params('tpl-1'),
    );

    expect(response.status).toBe(403);
  });
});

describe('email automation rules API', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    txSelectResults.length = 0;
    txMock.select.mockImplementation(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({ limit: vi.fn(() => Promise.resolve(txSelectResults.shift() ?? [])) })),
      })),
    }) as never);
    selectResults.length = 0;
    inserted.length = 0;
    updated.length = 0;
    requireCapabilityMock.mockResolvedValue(ADMIN);
    dbMock.select.mockImplementation(() => selectBuilder(selectResults.shift() || []));
    dbMock.transaction.mockImplementation(async (callback: (tx: typeof txMock) => Promise<unknown>) => callback(txMock));
    txMock.insert.mockImplementation(() => ({
      values: vi.fn((values: unknown) => {
        inserted.push(values);
        return Promise.resolve(undefined);
      }),
    }));
    txMock.update.mockImplementation(() => ({
      set: vi.fn((values: unknown) => {
        updated.push(values);
        return { where: vi.fn().mockResolvedValue(undefined) };
      }),
    }));
  });

  it('lists rules with their template names', async () => {
    selectResults.push([
      { id: 'rule-1', templateId: 'tpl-1', templateName: 'Document rejected', triggerType: 'document_rejected', delayMinutes: 0, isActive: true },
      { id: 'rule-2', templateId: 'tpl-2', templateName: 'Invoice issued', triggerType: 'invoice_issued', delayMinutes: 5, isActive: false },
    ]);
    const { GET } = await import('@/app/api/workspace/email-automation-rules/route');

    const response = await GET();

    expect(response.status).toBe(200);
    expect(requireCapabilityMock).toHaveBeenCalledWith('settings:read');
    const body = await response.json();
    expect(body.rules).toEqual([
      { id: 'rule-1', template_id: 'tpl-1', template_name: 'Document rejected', trigger_type: 'document_rejected', delay_minutes: 0, is_active: true },
      { id: 'rule-2', template_id: 'tpl-2', template_name: 'Invoice issued', trigger_type: 'invoice_issued', delay_minutes: 5, is_active: false },
    ]);
  });

  it('creates a rule for an existing template using the template trigger', async () => {
    selectResults.push([templateRow({ id: 'tpl-1', triggerType: 'request_reminder' })]);
    const { POST } = await import('@/app/api/workspace/email-automation-rules/route');

    const response = await POST(jsonRequest('http://localhost/api/workspace/email-automation-rules', 'POST', {
      template_id: 'tpl-1',
      delay_minutes: 0,
    }));

    expect(response.status).toBe(201);
    expect(requireCapabilityMock).toHaveBeenCalledWith('settings:write');
    expect(inserted[0]).toMatchObject({ templateId: 'tpl-1', triggerType: 'request_reminder', delayMinutes: 0, isActive: true });
  });

  it('returns 409 and inserts nothing when the template already has a rule', async () => {
    selectResults.push([templateRow({ id: 'tpl-1' })]);
    txSelectResults.push([{ id: 'rule-existing' }]);
    const { POST } = await import('@/app/api/workspace/email-automation-rules/route');

    const response = await POST(jsonRequest('http://localhost/api/workspace/email-automation-rules', 'POST', {
      template_id: 'tpl-1',
    }));

    expect(response.status).toBe(409);
    expect(inserted).toHaveLength(0);
    expect(recordAdminActivityMock).not.toHaveBeenCalled();
  });

  it('returns 404 when creating a rule for a missing template', async () => {
    selectResults.push([]);
    const { POST } = await import('@/app/api/workspace/email-automation-rules/route');

    const response = await POST(jsonRequest('http://localhost/api/workspace/email-automation-rules', 'POST', {
      template_id: 'nope',
    }));

    expect(response.status).toBe(404);
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('toggles a rule off', async () => {
    selectResults.push(
      [{ id: 'rule-1', isActive: true }],
    );
    const { PATCH } = await import('@/app/api/workspace/email-automation-rules/[id]/route');

    const response = await PATCH(
      jsonRequest('http://localhost/api/workspace/email-automation-rules/rule-1', 'PATCH', { is_active: false }),
      params('rule-1'),
    );

    expect(response.status).toBe(200);
    expect(updated[0]).toMatchObject({ isActive: false });
    expect(recordAdminActivityMock).toHaveBeenCalledWith(txMock, expect.objectContaining({ action: 'email_automation_rule.updated' }));
  });

  it('rejects a non-boolean toggle', async () => {
    const { PATCH } = await import('@/app/api/workspace/email-automation-rules/[id]/route');

    const response = await PATCH(
      jsonRequest('http://localhost/api/workspace/email-automation-rules/rule-1', 'PATCH', { is_active: 'yes' }),
      params('rule-1'),
    );

    expect(response.status).toBe(400);
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('refuses to toggle without settings:write', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const { PATCH } = await import('@/app/api/workspace/email-automation-rules/[id]/route');

    const response = await PATCH(
      jsonRequest('http://localhost/api/workspace/email-automation-rules/rule-1', 'PATCH', { is_active: false }),
      params('rule-1'),
    );

    expect(response.status).toBe(403);
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });
});
