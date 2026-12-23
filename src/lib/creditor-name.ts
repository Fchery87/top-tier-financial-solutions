/** How a company name is compared in the address book. Used by the server and the wizard. */
export function normalizeCreditorName(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLocaleLowerCase('en-US');
}
