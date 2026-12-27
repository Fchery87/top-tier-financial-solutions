import { randomUUID } from 'crypto';
import { and, asc, count, desc, eq, isNotNull, isNull, type SQL } from 'drizzle-orm';
import { db } from '@/db/client';
import { clients, consultationRequests, serviceEngagements, user } from '@/db/schema';
import { recordAdminActivity } from '@/lib/admin-activity';
import { isTeamRole } from '@/lib/capabilities';
import { decryptClientData, encryptClientData, readOptionalText, type ClientEncryptionInput } from '@/lib/db-encryption';
import { compareDisplayName, matchesClientSearch } from '@/lib/client-workspace/client-search';

export type ServiceType = (typeof serviceEngagements.$inferInsert)['serviceType'];
type Executor = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * The most client rows one search or name sort decrypts. Names and phone are encrypted with a random IV, so they cannot
 * be matched or ordered in SQL; the store scans the newest rows that pass the SQL filters (status, archived) and stops
 * here. Responses say when the cap was hit (`search_truncated`). Past a few thousand clients the next step is a keyed
 * blind index (HMAC of normalized name and phone tokens) for exact and prefix matches.
 */
export const SEARCH_SCAN_LIMIT = 2_000;

// ---------------------------------------------------------------------------------------------------------------------
// Create

export interface NewClientInput {
  firstName: string;
  lastName: string;
  email: string;
  phone: string | null;
  streetAddress: string | null;
  city: string | null;
  state: string | null;
  zipCode: string | null;
  dateOfBirth: string | null;
  ssnLast4: string | null;
  notes: string | null;
  userId: string | null;
}

async function insertClient(tx: Executor, input: NewClientInput & { leadId: string | null }, now: Date): Promise<string> {
  const encrypted = encryptClientData({
    firstName: input.firstName,
    lastName: input.lastName,
    phone: input.phone,
    streetAddress: input.streetAddress,
    city: input.city,
    state: input.state,
    zipCode: input.zipCode,
    dateOfBirth: input.dateOfBirth,
    ssnLast4: input.ssnLast4,
    notes: input.notes,
  });
  const [created] = await tx.insert(clients).values({
    id: randomUUID(),
    userId: input.userId,
    leadId: input.leadId,
    firstName: encrypted.firstName,
    lastName: encrypted.lastName,
    email: input.email,
    phone: encrypted.phone,
    streetAddress: encrypted.streetAddress,
    city: encrypted.city,
    state: encrypted.state,
    zipCode: encrypted.zipCode,
    dateOfBirth: encrypted.dateOfBirth,
    ssnLast4: encrypted.ssnLast4,
    status: 'active',
    notes: encrypted.notes ?? null,
    convertedAt: now,
    createdAt: now,
    updatedAt: now,
  }).returning({ id: clients.id });
  return created.id;
}

async function openEngagement(tx: Executor, clientId: string, serviceType: ServiceType, now: Date): Promise<string> {
  // New engagements always start at Lead: a gated stage needs attested Compliance Gate checks this engagement lacks.
  const [engagement] = await tx.insert(serviceEngagements).values({
    id: randomUUID(),
    clientId,
    serviceType,
    status: 'active',
    lifecycleStage: 'lead',
    openedAt: now,
    createdAt: now,
    updatedAt: now,
  }).returning({ id: serviceEngagements.id });
  return engagement.id;
}

/** Creates the client and, when asked, its initial engagement in one transaction. */
export async function createClient(input: NewClientInput & { serviceType: ServiceType | null; now: Date }) {
  return db.transaction(async (tx) => {
    const clientId = await insertClient(tx, { ...input, leadId: null }, input.now);
    const engagementId = input.serviceType ? await openEngagement(tx, clientId, input.serviceType, input.now) : null;
    return { clientId, engagementId };
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Lead conversion

export type ConvertLeadResult =
  | { result: 'converted'; clientId: string; engagementId: string; firstName: string; lastName: string; email: string }
  | { result: 'not_found' }
  | { result: 'already_converted'; clientId: string | null };

/**
 * Converts a lead: client + initial engagement + lead status 'converted', all in one transaction. The lead row is
 * locked first, so two concurrent conversions cannot both create a client.
 */
export async function convertLead(input: { leadId: string; serviceType: ServiceType; now: Date }): Promise<ConvertLeadResult> {
  return db.transaction(async (tx) => {
    const [lead] = await tx
      .select({
        id: consultationRequests.id,
        firstName: consultationRequests.firstName,
        lastName: consultationRequests.lastName,
        email: consultationRequests.email,
        phoneNumber: consultationRequests.phoneNumber,
        message: consultationRequests.message,
        status: consultationRequests.status,
      })
      .from(consultationRequests)
      .where(eq(consultationRequests.id, input.leadId))
      .for('update');
    if (!lead) return { result: 'not_found' as const };

    const [existing] = await tx.select({ id: clients.id }).from(clients).where(eq(clients.leadId, lead.id)).limit(1);
    if (lead.status === 'converted' || existing) {
      return { result: 'already_converted' as const, clientId: existing?.id ?? null };
    }

    const clientId = await insertClient(tx, {
      firstName: lead.firstName.trim(),
      lastName: lead.lastName.trim(),
      email: lead.email.trim(),
      phone: lead.phoneNumber?.trim() || null,
      streetAddress: null,
      city: null,
      state: null,
      zipCode: null,
      dateOfBirth: null,
      ssnLast4: null,
      notes: lead.message?.trim() || null,
      userId: null,
      leadId: lead.id,
    }, input.now);
    const engagementId = await openEngagement(tx, clientId, input.serviceType, input.now);
    await tx
      .update(consultationRequests)
      .set({ status: 'converted', updatedAt: input.now })
      .where(eq(consultationRequests.id, lead.id));
    return {
      result: 'converted' as const,
      clientId,
      engagementId,
      firstName: lead.firstName.trim(),
      lastName: lead.lastName.trim(),
      email: lead.email.trim(),
    };
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Update

export interface ClientUpdateInput {
  firstName?: string;
  lastName?: string;
  email?: string;
  phone?: string | null;
  streetAddress?: string | null;
  city?: string | null;
  state?: string | null;
  zipCode?: string | null;
  dateOfBirth?: string | null;
  ssnLast4?: string | null;
  notes?: string | null;
  status?: string;
  assignedTo?: string | null;
}

export type UpdateClientResult = { result: 'updated' } | { result: 'not_found' } | { result: 'invalid_assignee' };

const ENCRYPTED_KEYS = ['firstName', 'lastName', 'phone', 'streetAddress', 'city', 'state', 'zipCode', 'dateOfBirth', 'ssnLast4', 'notes'] as const;

export async function updateClient(clientId: string, input: ClientUpdateInput, now: Date): Promise<UpdateClientResult> {
  if (input.assignedTo) {
    const [assignee] = await db.select({ role: user.role, banned: user.banned }).from(user).where(eq(user.id, input.assignedTo)).limit(1);
    if (!assignee || !isTeamRole(assignee.role) || assignee.banned) return { result: 'invalid_assignee' };
  }

  const updateData: Partial<typeof clients.$inferInsert> = { updatedAt: now };
  // undefined = not sent; names are required by the route schema, the other encrypted fields may be cleared to null.
  const toEncrypt = Object.fromEntries(
    ENCRYPTED_KEYS.filter((key) => input[key] !== undefined).map((key) => [key, input[key]]),
  ) as ClientEncryptionInput;
  if (Object.keys(toEncrypt).length > 0) Object.assign(updateData, encryptClientData(toEncrypt));
  if (input.email !== undefined) updateData.email = input.email;
  if (input.status !== undefined) updateData.status = input.status;
  if (input.assignedTo !== undefined) updateData.assignedTo = input.assignedTo;

  const updated = await db.update(clients).set(updateData).where(eq(clients.id, clientId)).returning({ id: clients.id });
  return updated.length > 0 ? { result: 'updated' } : { result: 'not_found' };
}

// ---------------------------------------------------------------------------------------------------------------------
// Archive

/**
 * Soft archive (or restore). The row stays, so every signed agreement, disclosure, invoice, services-rendered event and
 * fee term that references it stays too (those foreign keys are RESTRICT). Audited in the same transaction.
 */
export async function setClientArchived(input: { clientId: string; archived: boolean; actorUserId: string; now: Date }) {
  return db.transaction(async (tx) => {
    const updated = await tx
      .update(clients)
      .set({ archivedAt: input.archived ? input.now : null, updatedAt: input.now })
      .where(eq(clients.id, input.clientId))
      .returning({ id: clients.id });
    if (updated.length === 0) return { result: 'not_found' as const };
    await recordAdminActivity(tx, {
      actorUserId: input.actorUserId,
      action: input.archived ? 'client_record.archived' : 'client_record.restored',
      subjectType: 'client_record',
      subjectId: input.clientId,
    });
    return { result: input.archived ? ('archived' as const) : ('restored' as const) };
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// List and search

export type ClientSortBy = 'name' | 'email' | 'status' | 'converted_at' | 'created_at';

export interface ListClientsInput {
  search: string;
  status: string | null;
  includeArchived: boolean;
  archivedOnly: boolean;
  sortBy: ClientSortBy;
  sortOrder: 'asc' | 'desc';
  limit: number;
  offset: number;
}

const listColumns = {
  id: clients.id,
  userId: clients.userId,
  leadId: clients.leadId,
  firstName: clients.firstName,
  lastName: clients.lastName,
  email: clients.email,
  phone: clients.phone,
  streetAddress: clients.streetAddress,
  city: clients.city,
  state: clients.state,
  zipCode: clients.zipCode,
  status: clients.status,
  notes: clients.notes,
  archivedAt: clients.archivedAt,
  convertedAt: clients.convertedAt,
  createdAt: clients.createdAt,
  updatedAt: clients.updatedAt,
  userName: user.name,
};

/** A list row with PII decrypted on the server. DOB and SSN last 4 are never selected for lists. */
export interface ClientListRow {
  id: string;
  userId: string | null;
  leadId: string | null;
  firstName: string | null;
  lastName: string | null;
  email: string;
  phone: string | null;
  streetAddress: string | null;
  city: string | null;
  state: string | null;
  zipCode: string | null;
  status: string | null;
  notes: string | null;
  /** A note is saved but cannot be read; `notes` is then null. */
  notesUnreadable?: boolean;
  archivedAt: Date | null;
  convertedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
  userName: string | null;
}



function decryptRow(row: ClientListRow): ClientListRow {
  const decrypted = decryptClientData({
    firstName: row.firstName,
    lastName: row.lastName,
    phone: row.phone,
    streetAddress: row.streetAddress,
    city: row.city,
    state: row.state,
    zipCode: row.zipCode,
    notes: row.notes,
  });
  const text = (value: unknown) => (typeof value === 'string' ? value : null);
  return {
    ...row,
    firstName: text(decrypted.firstName),
    lastName: text(decrypted.lastName),
    phone: text(decrypted.phone),
    streetAddress: text(decrypted.streetAddress),
    city: text(decrypted.city),
    state: text(decrypted.state),
    zipCode: text(decrypted.zipCode),
    notes: text(decrypted.notes),
    notesUnreadable: readOptionalText(row.notes).unreadable,
  };
}

export async function listClients(input: ListClientsInput): Promise<{ items: ClientListRow[]; total: number; searchTruncated: boolean }> {
  const conditions: SQL[] = [];
  if (input.archivedOnly) conditions.push(isNotNull(clients.archivedAt));
  else if (!input.includeArchived) conditions.push(isNull(clients.archivedAt));
  if (input.status) conditions.push(eq(clients.status, input.status));
  const where = conditions.length > 0 ? and(...conditions) : undefined;

  const search = input.search.trim();
  if (search || input.sortBy === 'name') {
    // Encrypted columns: decrypt a bounded candidate set here, filter and sort in memory, then page.
    const scanned = await db
      .select(listColumns)
      .from(clients)
      .leftJoin(user, eq(clients.userId, user.id))
      .where(where)
      .orderBy(desc(clients.createdAt), asc(clients.id))
      .limit(SEARCH_SCAN_LIMIT + 1);
    const searchTruncated = scanned.length > SEARCH_SCAN_LIMIT;
    const matches = scanned
      .slice(0, SEARCH_SCAN_LIMIT)
      .map(decryptRow)
      .filter((row) => matchesClientSearch(row, search));
    // In-memory results are ordered by decrypted display name, and sort_order=desc reverses it (also with a search).
    matches.sort(compareDisplayName);
    if (input.sortBy === 'name' && input.sortOrder === 'desc') matches.reverse();
    return { items: matches.slice(input.offset, input.offset + input.limit), total: matches.length, searchTruncated };
  }

  const sortColumn = input.sortBy === 'email' ? clients.email
    : input.sortBy === 'status' ? clients.status
    : input.sortBy === 'converted_at' ? clients.convertedAt
    : clients.createdAt;
  const direction = input.sortOrder === 'asc' ? asc : desc;
  const [rows, [{ total }]] = await Promise.all([
    db
      .select(listColumns)
      .from(clients)
      .leftJoin(user, eq(clients.userId, user.id))
      .where(where)
      .orderBy(direction(sortColumn), asc(clients.id))
      .limit(input.limit)
      .offset(input.offset),
    db.select({ total: count() }).from(clients).where(where),
  ]);
  return { items: rows.map(decryptRow), total: Number(total), searchTruncated: false };
}
