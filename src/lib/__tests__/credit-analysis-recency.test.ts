// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { analysisRecency } from '@/lib/credit-analysis-recency';

describe('analysisRecency', () => {
  it('ranks by updated_at, falling back to created_at for legacy rows', () => {
    const { sql: text } = new PgDialect().sqlToQuery(analysisRecency);
    expect(text).toBe('coalesce("credit_analyses"."updated_at", "credit_analyses"."created_at")');
  });
});
