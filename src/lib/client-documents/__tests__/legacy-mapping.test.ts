import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { identityDocTypeEnum } from '@/db/schema';
import { mapLegacyFileType } from '@/lib/client-documents/legacy-mapping';

describe('mapLegacyFileType', () => {
  it.each([
    ['id_document', 'government_id'], ['credit_report', 'credit_report'], ['dispute_letter', 'correspondence'],
    ['correspondence', 'correspondence'], ['other', 'other'], [null, 'other'], ['something_new', 'other'],
  ])('maps %s to %s', (input, expected) => {
    expect(mapLegacyFileType(input)).toBe(expected);
  });

  // The portal also accepts these values, and the document checklist counts them today, so a
  // client with one of them must keep a completed identity or proof-of-address item.
  it.each([
    ['identity_document', 'government_id'], ['proof_of_address', 'proof_of_address'],
  ])('keeps the checklist meaning of portal type %s as %s', (input, expected) => {
    expect(mapLegacyFileType(input)).toBe(expected);
  });

  it.each([
    'government_id', 'ssn_card', 'proof_of_address', 'agreement_copy', 'bureau_letter',
  ])('passes an existing document type %s through unchanged', (input) => {
    expect(mapLegacyFileType(input)).toBe(input);
  });
});

describe('migration 0059 legacy copy', () => {
  const migration = readFileSync(join(process.cwd(), 'drizzle', '0059_unify_client_documents.sql'), 'utf8');

  it('passes every document type through, as mapLegacyFileType does', () => {
    const passThrough = migration.match(/WHEN d\."file_type" IN \(([^)]*)\)\s+THEN d\."file_type"/);
    const values = passThrough?.[1].split(',').map((value) => value.trim().replace(/'/g, '')).sort();
    expect(values).toEqual([...identityDocTypeEnum.enumValues].sort());
  });

  it('maps the legacy-only values the same way as mapLegacyFileType', () => {
    expect(migration).toContain(`WHEN d."file_type" IN ('id_document', 'identity_document') THEN '${mapLegacyFileType('id_document')}'`);
    expect(mapLegacyFileType('identity_document')).toBe('government_id');
    expect(migration).toContain(`WHEN d."file_type" = 'dispute_letter' THEN '${mapLegacyFileType('dispute_letter')}'`);
    expect(migration).toContain(`ELSE '${mapLegacyFileType('unknown')}'`);
  });

  it('copies legacy rows as accepted so they keep counting toward the Compliance Gate', () => {
    expect(migration).toContain(`'accepted'::"public"."document_review_status", d."id"`);
    expect(migration).toContain('ON CONFLICT ("legacy_client_document_id") DO NOTHING');
  });
});
