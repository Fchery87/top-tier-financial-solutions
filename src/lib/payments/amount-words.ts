const ONES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];

function underThousand(n: number): string {
  const parts: string[] = [];
  const hundreds = Math.floor(n / 100);
  const rest = n % 100;
  if (hundreds) parts.push(`${ONES[hundreds]} hundred`);
  if (rest) {
    parts.push(rest < 20 ? ONES[rest] : `${TENS[Math.floor(rest / 10)]}${rest % 10 ? `-${ONES[rest % 10]}` : ''}`);
  }
  return parts.join(' ');
}

/** Legal amount for a draft, e.g. 12345 -> "One hundred twenty-three and 45/100 dollars". */
export function amountInWords(cents: number): string {
  if (!Number.isInteger(cents) || cents < 0) throw new RangeError('cents must be a non-negative integer');
  const dollars = Math.floor(cents / 100);
  const remainder = cents % 100;
  let words: string;
  if (dollars === 0) {
    words = 'zero';
  } else {
    const groups: string[] = [];
    const millions = Math.floor(dollars / 1_000_000);
    const thousands = Math.floor((dollars % 1_000_000) / 1000);
    const units = dollars % 1000;
    if (millions) groups.push(`${underThousand(millions)} million`);
    if (thousands) groups.push(`${underThousand(thousands)} thousand`);
    if (units) groups.push(underThousand(units));
    words = groups.join(' ');
  }
  return `${words.charAt(0).toUpperCase()}${words.slice(1)} and ${String(remainder).padStart(2, '0')}/100 dollars`;
}
