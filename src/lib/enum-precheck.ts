import { negativeItemTypeEnum, type NegativeItemType } from '@/db/schema';

export function findOutOfEnumValues(values: Array<string | null>, allowed: readonly string[]): string[] {
  const allowedSet = new Set(allowed);
  const unknown = new Set<string>();
  for (const value of values) {
    if (value !== null && !allowedSet.has(value)) unknown.add(value);
  }
  return [...unknown].sort();
}

export function toNegativeItemType(value: string): NegativeItemType {
  return (negativeItemTypeEnum.enumValues as readonly string[]).includes(value)
    ? (value as NegativeItemType)
    : 'other';
}
