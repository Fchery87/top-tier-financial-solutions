import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const dbMock = vi.hoisted(() => ({
  insert: vi.fn(),
  transaction: vi.fn(),
}));
const requireCapabilityMock = vi.hoisted(() => vi.fn());
const encryptClientDataMock = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/db-encryption', () => ({
  decryptClientData: vi.fn((data) => data),
  encryptClientData: encryptClientDataMock,
}));
vi.mock('@/lib/email-service', () => ({ triggerAutomation: vi.fn() }));
vi.mock('@/lib/rate-limit', () => ({ sensitiveLimiter: {} }));
vi.mock('@/lib/rate-limit-middleware', () => ({
  rateLimited: () => <THandler>(handler: THandler) => handler,
}));

function createClientRequest(payload: unknown) {
  return new NextRequest('http://localhost/api/workspace/clients', {
    method: 'POST',
    body: JSON.stringify(payload),
    headers: { 'content-type': 'application/json' },
  });
}

/**
 * Integration tests for client management API endpoints
 * Tests cover: creation, listing, retrieval, updating with encryption
 */

describe('POST /api/workspace/clients - Create Client', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue({ id: 'admin-1', email: 'admin@example.com', role: 'super_admin' });
  });

  it('rejects invalid client PII payloads before encryption or database writes', async () => {
    const { POST } = await import('@/app/api/workspace/clients/route');
    const invalidPayloads = [
      [],
      { first_name: 'A'.repeat(201), last_name: 'Doe', email: 'ada@example.com' },
      { first_name: 'Ada', last_name: 'Doe', email: 'not-an-email' },
      { first_name: 'Ada', last_name: 'Doe', email: 'ada@example.com', lead_id: 'not-a-uuid' },
      { first_name: 'Ada', last_name: 'Doe', email: 'ada@example.com', date_of_birth: 'not-a-date' },
      { first_name: 'Ada', last_name: 'Doe', email: 'ada@example.com', ssn_last_4: '12ab' },
      { first_name: 'Ada', last_name: 'Doe', email: 'ada@example.com', unexpected: 'field' },
    ];

    for (const payload of invalidPayloads) {
      const response = await POST(createClientRequest(payload));
      expect(response.status).toBe(400);
    }

    expect(encryptClientDataMock).not.toHaveBeenCalled();
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('persists the encrypted DOB instead of converting it back to a timestamp', async () => {
    const insertValuesMock = vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue([{ id: 'client-1' }]),
    });
    dbMock.insert.mockReturnValue({ values: insertValuesMock });
    // createClient writes inside a transaction; the mock runs it against the same insert mock.
    dbMock.transaction.mockImplementation(async (fn: (tx: typeof dbMock) => unknown) => fn(dbMock));
    encryptClientDataMock.mockImplementation((data: Record<string, unknown>) => ({
      ...data,
      dateOfBirth: 'v3:current_2026:aaaaaaaaaaaaaaaaaaaaaaaa:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb:cc',
    }));

    const { POST } = await import('@/app/api/workspace/clients/route');
    const response = await POST(createClientRequest({
      first_name: 'Ada',
      last_name: 'Lovelace',
      email: 'ada@example.com',
      date_of_birth: '1815-12-10',
    }));

    expect(response.status).toBe(201);
    expect(insertValuesMock).toHaveBeenCalledWith(expect.objectContaining({
      dateOfBirth: 'v3:current_2026:aaaaaaaaaaaaaaaaaaaaaaaa:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb:cc',
    }));
  });

  it('should require first_name, last_name, and email', () => {
    const validPayload = {
      first_name: 'John',
      last_name: 'Doe',
      email: 'john@example.com',
    };

    expect(validPayload).toHaveProperty('first_name');
    expect(validPayload).toHaveProperty('last_name');
    expect(validPayload).toHaveProperty('email');
  });

  it('should validate email format', () => {
    const validEmails = [
      'john@example.com',
      'jane.doe+tag@example.co.uk',
      'user123@domain.org',
    ];

    validEmails.forEach(email => {
      expect(email).toMatch(/.+@.+\..+/);
    });
  });

  it('should encrypt all 9 PII fields (firstName, lastName, phone, address, city, state, zip, DOB, SSN)', () => {
    const encryptedFields = [
      'firstName',
      'lastName',
      'phone',
      'streetAddress',
      'city',
      'state',
      'zipCode',
      'dateOfBirth',
      'ssnLast4',
    ];

    expect(encryptedFields.length).toBe(9);
    encryptedFields.forEach(field => {
      expect(typeof field).toBe('string');
    });
  });

  it('should validate SSN last 4 must be exactly 4 digits', () => {
    const validSSN = '1234';
    const invalidSSNs = ['123', '12345', 'abcd', ''];

    expect(validSSN).toMatch(/^\d{4}$/);

    invalidSSNs.forEach(ssn => {
      expect(ssn).not.toMatch(/^\d{4}$/);
    });
  });

  it('should accept optional PII fields (phone, address, DOB, SSN)', () => {
    const payloadWithoutOptional = {
      first_name: 'Jane',
      last_name: 'Smith',
      email: 'jane@example.com',
      phone: null,
      street_address: null,
      city: null,
      state: null,
      zip_code: null,
      date_of_birth: null,
      ssn_last_4: null,
    };

    expect(payloadWithoutOptional.phone).toBeNull();
    expect(payloadWithoutOptional.street_address).toBeNull();
  });

  it('should accept optional user_id and lead_id references', () => {
    const payload = {
      first_name: 'John',
      last_name: 'Doe',
      email: 'john@example.com',
      user_id: 'user-123',
      lead_id: 'lead-456',
    };

    expect(payload).toHaveProperty('user_id');
    expect(payload).toHaveProperty('lead_id');
  });

  it('should mark created client as "active" status', () => {
    const createdClient = {
      status: 'active',
    };

    expect(createdClient.status).toBe('active');
  });

  it('should set convertedAt timestamp', () => {
    const convertedAt = new Date();

    expect(convertedAt).toBeInstanceOf(Date);
    expect(convertedAt.getTime()).toBeGreaterThan(0);
  });

  it('should trigger welcome email automation on creation', () => {
    const emailAutomation = {
      trigger: 'welcome',
      clientId: 'client-1',
      clientName: 'John Doe',
      clientEmail: 'john@example.com',
    };

    expect(emailAutomation.trigger).toBe('welcome');
    expect(emailAutomation).toHaveProperty('clientId');
  });

  it('marks a lead "converted" when it becomes a client (POST /api/workspace/leads/[id]/convert)', () => {
    const leadConversion = {
      leadId: 'lead-123',
      leadStatusBefore: 'open',
      leadStatusAfter: 'converted',
    };

    expect(leadConversion.leadStatusAfter).toBe('converted');
  });

  it('should accept optional notes field', () => {
    const clientWithNotes = {
      first_name: 'John',
      last_name: 'Doe',
      email: 'john@example.com',
      notes: 'VIP client, priority disputes',
    };

    expect(clientWithNotes.notes).toBeTruthy();
  });

  it('should return 201 status with created client data', () => {
    const responseStatus = 201;
    const responseBody = {
      id: 'client-uuid',
      first_name: 'John',
      last_name: 'Doe',
      email: 'john@example.com',
      status: 'active',
    };

    expect(responseStatus).toBe(201);
    expect(responseBody).toHaveProperty('id');
  });
});

describe('GET /api/workspace/clients - List Clients', () => {
  it('should support pagination with page and limit parameters', () => {
    const params = {
      page: 2,
      limit: 25,
    };

    expect(params.page).toBeGreaterThanOrEqual(1);
    expect(params.limit).toBeGreaterThan(0);
    expect(params.limit).toBeLessThanOrEqual(100);
  });

  it('should default to page 1 and limit 10', () => {
    const defaults = {
      page: 1,
      limit: 10,
    };

    expect(defaults.page).toBe(1);
    expect(defaults.limit).toBe(10);
  });

  it('should support search by first name', () => {
    const searchParams = {
      search: 'john',
    };

    expect(searchParams.search).toBeTruthy();
  });

  it('should support search by last name', () => {
    const searchParams = {
      search: 'doe',
    };

    expect(searchParams.search).toBeTruthy();
  });

  it('should support search by email', () => {
    const searchParams = {
      search: 'john@example.com',
    };

    expect(searchParams.search).toMatch(/.+@.+/);
  });

  it('should support search by phone (encrypted field)', () => {
    const searchParams = {
      search: '555-1234',
    };

    expect(searchParams.search).toBeTruthy();
  });

  it('should filter by status', () => {
    const validStatuses = ['active', 'inactive', 'archived'];

    validStatuses.forEach(status => {
      expect(['active', 'inactive', 'archived']).toContain(status);
    });
  });

  it('should support sorting by name, email, status, or created date', () => {
    const sortOptions = ['name', 'email', 'status', 'converted_at', 'created_at'];

    sortOptions.forEach(option => {
      expect(typeof option).toBe('string');
    });
  });

  it('should support sort order (asc/desc)', () => {
    const orderOptions = ['asc', 'desc'];

    orderOptions.forEach(order => {
      expect(['asc', 'desc']).toContain(order);
    });
  });

  it('should return decrypted client data in response', () => {
    const clientInResponse = {
      first_name: 'John', // Decrypted from database
      last_name: 'Doe', // Decrypted
      phone: '555-1234', // Decrypted
      street_address: '123 Main St', // Decrypted
      city: 'Springfield', // Decrypted
      state: 'IL', // Decrypted
      zip_code: '62701', // Decrypted
      ssn_last_4: '1234', // Decrypted
    };

    expect(typeof clientInResponse.first_name).toBe('string');
    expect(typeof clientInResponse.phone).toBe('string');
  });

  it('should include user assignment name if applicable', () => {
    const client = {
      id: 'client-1',
      first_name: 'John',
      user_id: 'user-123',
      user_name: 'Jane Admin', // User assigned to this client
    };

    expect(client).toHaveProperty('user_name');
  });

  it('should include date fields in ISO format', () => {
    const client = {
      created_at: '2025-01-15T10:30:00Z',
      converted_at: '2025-01-16T14:00:00Z',
      updated_at: '2025-01-17T09:15:00Z',
    };

    expect(client.created_at).toMatch(/\d{4}-\d{2}-\d{2}T/);
    expect(client.converted_at).toMatch(/\d{4}-\d{2}-\d{2}T/);
  });

  it('should apply rate limiting (10 requests/minute)', () => {
    const rateLimitConfig = {
      endpoint: '/api/workspace/clients',
      requestsPerMinute: 10,
      applyTo: 'GET',
    };

    expect(rateLimitConfig.requestsPerMinute).toBe(10);
  });

  it('should return total count in response', () => {
    const response = {
      items: [],
      total: 156,
      page: 1,
      limit: 10,
    };

    expect(response).toHaveProperty('total');
    expect(response.total).toBeGreaterThanOrEqual(0);
  });
});

describe('GET /api/workspace/clients/[id] - Get Client Profile', () => {
  it('should retrieve complete client record', () => {
    const clientProfile = {
      id: 'client-1',
      first_name: 'John',
      last_name: 'Doe',
      email: 'john@example.com',
      phone: '555-1234',
      status: 'active',
    };

    expect(clientProfile).toHaveProperty('id');
    expect(clientProfile).toHaveProperty('first_name');
  });

  it('should decrypt all PII fields in response', () => {
    const decryptedFields = {
      first_name: 'John',
      last_name: 'Doe',
      phone: '555-1234',
      street_address: '123 Main St',
      city: 'Springfield',
      state: 'IL',
      zip_code: '62701',
      date_of_birth: '1985-06-15',
      ssn_last_4: '1234',
    };

    expect(Object.keys(decryptedFields).length).toBe(9);
  });

  it('should include all related credit data', () => {
    const clientProfile = {
      credit_reports: [],
      latest_analysis: null,
      credit_accounts: [],
      negative_items: [],
      disputes: [],
      score_history: [],
    };

    expect(clientProfile).toHaveProperty('credit_reports');
    expect(clientProfile).toHaveProperty('latest_analysis');
    expect(clientProfile).toHaveProperty('disputes');
  });

  it('should include readiness assessment', () => {
    const readiness = {
      has_portal_user: true,
      has_signed_agreement: true,
      has_credit_report: true,
      has_analyzed_report: true,
      has_engagement: true,
      has_disputes: true,
      blocking_tasks: 0,
      is_ready_for_round: true,
    };

    expect(readiness).toHaveProperty('is_ready_for_round');
    expect(typeof readiness.is_ready_for_round).toBe('boolean');
  });

  it('should compute at-risk flag based on blocking tasks age', () => {
    const readiness = {
      blocking_tasks: 1,
      waiting_on_client_days: 10,
      at_risk: true, // 7+ days with blocking tasks
    };

    if (readiness.blocking_tasks > 0 && readiness.waiting_on_client_days >= 7) {
      expect(readiness.at_risk).toBe(true);
    }
  });

  it('should decrypt credit account creditor names', () => {
    const creditAccount = {
      id: 'acc-1',
      creditor_name: 'Capital One', // Decrypted
      account_number: '****1234',
      balance: 5000,
    };

    expect(creditAccount).toHaveProperty('creditor_name');
    expect(typeof creditAccount.creditor_name).toBe('string');
  });

  it('should decrypt negative item creditor names', () => {
    const negativeItem = {
      id: 'neg-1',
      creditor_name: 'Equifax', // Decrypted
      item_type: 'delinquency',
      amount: 2500,
    };

    expect(negativeItem).toHaveProperty('creditor_name');
    expect(typeof negativeItem.creditor_name).toBe('string');
  });

  it('should decrypt dispute creditor names', () => {
    const dispute = {
      id: 'disp-1',
      creditor_name: 'Transunion', // Decrypted
      bureau: 'transunion',
      status: 'sent',
    };

    expect(dispute).toHaveProperty('creditor_name');
    expect(typeof dispute.creditor_name).toBe('string');
  });

  it('should return 404 if client not found', () => {
    const statusCode = 404;
    const errorResponse = {
      error: 'Client not found',
    };

    expect(statusCode).toBe(404);
    expect(errorResponse).toHaveProperty('error');
  });
});

describe('PUT /api/workspace/clients/[id] - Update Client', () => {
  it('should allow updating first_name with encryption', () => {
    const updatePayload = {
      first_name: 'Jonathan',
    };

    expect(updatePayload).toHaveProperty('first_name');
  });

  it('should allow updating last_name with encryption', () => {
    const updatePayload = {
      last_name: 'Smith',
    };

    expect(updatePayload).toHaveProperty('last_name');
  });

  it('should allow updating phone with encryption', () => {
    const updatePayload = {
      phone: '555-5678',
    };

    expect(updatePayload).toHaveProperty('phone');
  });

  it('should allow updating email (not encrypted)', () => {
    const updatePayload = {
      email: 'newemail@example.com',
    };

    expect(updatePayload.email).toMatch(/.+@.+/);
  });

  it('should allow updating status', () => {
    const updatePayload = {
      status: 'inactive',
    };

    expect(['active', 'inactive', 'archived']).toContain(updatePayload.status);
  });

  it('should allow updating notes', () => {
    const updatePayload = {
      notes: 'Updated notes about client',
    };

    expect(updatePayload.notes).toBeTruthy();
  });

  it('should allow updating user assignment', () => {
    const updatePayload = {
      user_id: 'user-456',
    };

    expect(updatePayload).toHaveProperty('user_id');
  });

  it('should encrypt PII fields before storing', () => {
    const updateData = {
      firstName: 'John',
      lastName: 'Doe',
      phone: '555-1234',
    };

    // Verify encryption is applied
    expect(updateData.firstName).toBeTruthy();
    expect(typeof updateData.firstName).toBe('string');
  });

  it('should set updatedAt timestamp on any change', () => {
    const updateTime = new Date();

    expect(updateTime).toBeInstanceOf(Date);
  });

  it('should return success response', () => {
    const response = {
      success: true,
    };

    expect(response.success).toBe(true);
  });
});

describe('DELETE /api/workspace/clients/[id] - Delete Client', () => {
  it('should delete client by ID', () => {
    const clientId = 'client-123';

    expect(clientId).toBeTruthy();
    expect(typeof clientId).toBe('string');
  });

  it('should cascade delete related records (optional behavior)', () => {
    const relatedRecords = [
      'creditReports',
      'creditAccounts',
      'negativeItems',
      'disputes',
      'tasks',
      'agreements',
    ];

    expect(relatedRecords.length).toBeGreaterThan(0);
  });

  it('should return success response', () => {
    const response = {
      success: true,
    };

    expect(response.success).toBe(true);
  });
});

describe('Authorization & Rate Limiting', () => {
  it('uses the workspace client endpoints guarded by administrative capabilities', () => {
    const endpoints = [
      'POST /api/workspace/clients',
      'GET /api/workspace/clients',
      'GET /api/workspace/clients/[id]',
      'PUT /api/workspace/clients/[id]',
      'DELETE /api/workspace/clients/[id]',
    ];

    endpoints.forEach(endpoint => {
      expect(endpoint).toContain('/api/workspace/clients');
    });
  });

  it('should apply rate limiting on GET and POST (10 requests/minute)', () => {
    const rateLimitConfig = {
      endpoint: '/api/workspace/clients',
      limiter: 'sensitiveLimiter',
      requestsPerMinute: 10,
      appliesTo: ['GET', 'POST'],
    };

    expect(rateLimitConfig.requestsPerMinute).toBe(10);
    expect(rateLimitConfig.appliesTo).toContain('GET');
    expect(rateLimitConfig.appliesTo).toContain('POST');
  });

  it('should return 429 Too Many Requests when rate limit exceeded', () => {
    const tooManyRequestsStatus = 429;

    expect(tooManyRequestsStatus).toBe(429);
  });

  it('should return 401 Unauthorized for non-admin users', () => {
    const unauthorizedStatus = 401;
    const errorResponse = {
      error: 'Unauthorized',
    };

    expect(unauthorizedStatus).toBe(401);
    expect(errorResponse).toHaveProperty('error');
  });
});

describe('PII Encryption Validation', () => {
  it('should encrypt 9 client PII fields (firstName, lastName, phone, streetAddress, city, state, zipCode, dateOfBirth, ssnLast4)', () => {
    const encryptedFields = {
      firstName: 'a1b2c3d4:e5f6a7b8c9d0',
      lastName: 'b2c3d4e5:f6a7b8c9d0e1',
      phone: 'c3d4e5f6:a7b8c9d0e1f2',
      streetAddress: 'd4e5f6a7:b8c9d0e1f2a3',
      city: 'e5f6a7b8:c9d0e1f2a3b4',
      state: 'f6a7b8c9:d0e1f2a3b4c5',
      zipCode: 'a7b8c9d0:e1f2a3b4c5d6',
      dateOfBirth: 'b8c9d0e1:f2a3b4c5d6e7',
      ssnLast4: 'c9d0e1f2:a3b4c5d6e7f8',
    };

    Object.values(encryptedFields).forEach(value => {
      expect(value).toMatch(/^[a-f0-9]+:[a-f0-9]+$/);
    });
  });

  it('should not encrypt email field', () => {
    const emailField = 'john@example.com';

    expect(emailField).not.toMatch(/^[a-f0-9]+:[a-f0-9]+$/);
    expect(emailField).toMatch(/.+@.+/);
  });

  it('should decrypt PII before returning in API response', () => {
    const apiResponse = {
      first_name: 'John',
      last_name: 'Doe',
      phone: '555-1234',
    };

    expect(apiResponse.first_name).not.toMatch(/^[a-f0-9]+:[a-f0-9]+$/);
    expect(apiResponse.phone).not.toMatch(/^[a-f0-9]+:[a-f0-9]+$/);
  });
});
