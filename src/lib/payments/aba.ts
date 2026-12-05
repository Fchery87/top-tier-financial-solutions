/** ABA routing number: nine digits whose weighted sum (3,7,1 repeating) is a multiple of 10. */
export function isValidRoutingNumber(value: string): boolean {
  if (!/^\d{9}$/.test(value)) return false;
  const d = value.split('').map(Number);
  const sum = 3 * (d[0] + d[3] + d[6]) + 7 * (d[1] + d[4] + d[7]) + (d[2] + d[5] + d[8]);
  return sum % 10 === 0;
}

/** US bank account numbers are 4 to 17 digits. */
export function isValidAccountNumber(value: string): boolean {
  return /^\d{4,17}$/.test(value);
}
