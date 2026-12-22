import { getBureauConfig } from '@/lib/dispute-config-loader';

/** A letter addressed to a bureau or agency that `config/dispute-strategies.yaml` does not define. */
export class UnknownBureauError extends Error {
  constructor() {
    super('Unknown bureau');
  }
}

/** The dispute mailing address of a bureau or secondary agency, from the YAML only; null when it is not defined. */
export function bureauMailingAddress(bureau: string): string | null {
  return getBureauConfig(bureau)?.address.trim() || null;
}

/** The same address for a letter being written: an unknown bureau is refused, never addressed to another one. */
export function requireBureauMailingAddress(bureau: string): string {
  const address = bureauMailingAddress(bureau);
  if (!address) throw new UnknownBureauError();
  return address;
}
