# Database - Agent Development Guide

## Package identity
Neon PostgreSQL database managed with Drizzle ORM (`db/client.ts`, `db/schema.ts`, `drizzle/`). Uses `@neondatabase/serverless` WebSocket `Pool` (required for `db.transaction()` and row locks).

## Commands
```powershell
npm run db:generate   # Generate SQL migration from db/schema.ts
npm run db:migrate    # Apply migrations (never run against production without owner approval)
npm run db:studio     # Inspect database locally
```

## Patterns and conventions
- Always import `db` from `@/db/client` and tables/enums from `@/db/schema`.
- Never edit or delete already-shipped SQL files in `drizzle/`.
- Use `randomUUID()` `text` primary keys for new tables, `pgEnum` for status columns that drive behavior, and explicit `createdAt`/`updatedAt` timestamps.
- In raw SQL transactions with `LEFT JOIN` and row locking, always qualify every column name and write `FOR UPDATE OF <primary_table>`.
- Legal and financial records (`client_agreements`, `disclosure_acknowledgments`, `invoices`, `deletion_charges`, `bank_authorizations`, `payment_attempts`) must never silently cascade-delete when a client is archived.
- Encrypt PII columns at rest (names, phone, DOB, SSN last-4, street address, bank account numbers) and register new encrypted columns in `scripts/rotate-encryption-keys.ts`.
- Run `scripts/enum-precheck.ts` read-only and test migrations against a local/throwaway Postgres replay before shipping.

## Key files
- Database client: `db/client.ts` (WebSocket `Pool`)
- Schema definition: `db/schema.ts`
- Migrations & journal: `drizzle/`, `drizzle/meta/_journal.json`
- Drizzle config: `drizzle.config.ts`
