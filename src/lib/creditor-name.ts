/** How a company name is compared in the address book. Used by the server and the wizard. */
export function normalizeCreditorName(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLocaleLowerCase('en-US');
}

/** Words a company is written with or without: legal forms and a few generic descriptions. */
const OPTIONAL_WORDS = new Set(['llc', 'inc', 'incorporated', 'corp', 'corporation', 'co', 'company', 'ltd', 'limited', 'lp', 'llp', 'na', 'associates', 'group', 'services', 'holdings']);

const coreName = (name: string) => normalizeCreditorName(name).replace(/\./g, '').split(/[^\p{L}\p{N}]+/u)
  .filter(word => word && !OPTIONAL_WORDS.has(word)).join(' ');

/**
 * Two names written differently that may be one company. Only for warning staff: names that are not equal are never
 * merged or matched.
 */
export function maySameCompany(a: string, b: string): boolean {
  const core = coreName(a);
  return normalizeCreditorName(a) !== normalizeCreditorName(b) && core !== '' && core === coreName(b);
}
