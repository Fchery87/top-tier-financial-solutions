import { z } from 'zod';
import { serviceEngagementTypeEnum } from '@/db/schema';
import { noEncryptedInput } from '@/lib/request-validation';

/**
 * Request field schemas shared by the client create, update and lead-convert routes.
 * A blank or whitespace-only string means "no value" and becomes null (a cleared date input sends '').
 */
const blankToNull = (value: unknown) => (typeof value === 'string' && value.trim() === '' ? null : value);

export const optionalText = (max: number) =>
  noEncryptedInput(z.preprocess(blankToNull, z.string().trim().max(max).nullable()).optional());

export const optionalDate = z.preprocess(blankToNull, z.iso.date().nullable()).optional();

export const ssnLast4Field = z.preprocess(blankToNull, z.string().trim().regex(/^\d{4}$/).nullable()).optional();

export const serviceTypeField = z.enum(serviceEngagementTypeEnum.enumValues);
