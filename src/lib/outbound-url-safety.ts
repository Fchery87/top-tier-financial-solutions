import { BlockList, isIP } from 'net';
import { lookup as dnsLookup } from 'dns/promises';

/**
 * Guards outbound requests to operator-configured endpoints (the custom LLM endpoint) against SSRF: only HTTPS,
 * no embedded credentials, and no host that is or resolves to a loopback, private (RFC1918), carrier-grade NAT,
 * link-local (cloud metadata) or private IPv6 address, including IPv6 forms that embed an IPv4 address
 * (IPv4-compatible, IPv4-translated, 6to4, Teredo, NAT64). IPv4-mapped IPv6 addresses are checked as their IPv4 form.
 */

const PRIVATE_RANGES = new BlockList();
PRIVATE_RANGES.addSubnet('0.0.0.0', 8, 'ipv4'); // "this" network, incl. 0.0.0.0
PRIVATE_RANGES.addSubnet('10.0.0.0', 8, 'ipv4'); // RFC1918
PRIVATE_RANGES.addSubnet('100.64.0.0', 10, 'ipv4'); // carrier-grade NAT
PRIVATE_RANGES.addSubnet('127.0.0.0', 8, 'ipv4'); // loopback
PRIVATE_RANGES.addSubnet('169.254.0.0', 16, 'ipv4'); // link-local, cloud metadata
PRIVATE_RANGES.addSubnet('172.16.0.0', 12, 'ipv4'); // RFC1918
PRIVATE_RANGES.addSubnet('192.0.0.0', 24, 'ipv4'); // IETF protocol assignments
PRIVATE_RANGES.addSubnet('192.168.0.0', 16, 'ipv4'); // RFC1918
PRIVATE_RANGES.addSubnet('198.18.0.0', 15, 'ipv4'); // benchmarking
PRIVATE_RANGES.addSubnet('224.0.0.0', 3, 'ipv4'); // multicast and reserved, incl. broadcast
PRIVATE_RANGES.addSubnet('::', 96, 'ipv6'); // unspecified, loopback and deprecated IPv4-compatible (::a.b.c.d)
PRIVATE_RANGES.addSubnet('::ffff:0:0:0', 96, 'ipv6'); // IPv4-translated (::ffff:0:a.b.c.d)
PRIVATE_RANGES.addSubnet('2002::', 16, 'ipv6'); // 6to4 embeds an arbitrary IPv4 address
PRIVATE_RANGES.addSubnet('2001::', 32, 'ipv6'); // Teredo embeds an arbitrary IPv4 address
PRIVATE_RANGES.addSubnet('fc00::', 7, 'ipv6'); // unique local
PRIVATE_RANGES.addSubnet('fe80::', 10, 'ipv6'); // link-local
PRIVATE_RANGES.addSubnet('ff00::', 8, 'ipv6'); // multicast
PRIVATE_RANGES.addSubnet('64:ff9b::', 96, 'ipv6'); // NAT64 can reach any IPv4 address

const IPV4_MAPPED = /^::ffff:(?:(\d{1,3}(?:\.\d{1,3}){3})|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/i;

/** The embedded IPv4 address of an IPv4-mapped IPv6 address (`::ffff:a.b.c.d` or `::ffff:XXXX:XXXX`), else null. */
function mappedIpv4(address: string): string | null {
  const match = IPV4_MAPPED.exec(address);
  if (!match) return null;
  if (match[1]) return match[1];
  const high = parseInt(match[2], 16);
  const low = parseInt(match[3], 16);
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.');
}

/** True for an IP literal in a loopback, private, link-local, CGNAT, multicast or private IPv6 range. */
export function isPrivateAddress(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, '').toLowerCase();
  const family = isIP(bare);
  if (family === 4) return PRIVATE_RANGES.check(bare, 'ipv4');
  if (family === 6) {
    const mapped = mappedIpv4(bare);
    if (mapped) return PRIVATE_RANGES.check(mapped, 'ipv4');
    return PRIVATE_RANGES.check(bare, 'ipv6');
  }
  return false;
}

function isLocalHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return host === 'localhost' || host.endsWith('.localhost') || host === '';
}

export type OutboundUrlCheck = { ok: true; url: URL } | { ok: false; reason: string };

/** Synchronous check of a URL string: HTTPS, no credentials, and no local or private IP literal host. */
export function validateOutboundHttpsUrl(value: string): OutboundUrlCheck {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, reason: 'The endpoint is not a valid URL' };
  }
  if (url.protocol !== 'https:') return { ok: false, reason: 'The endpoint must use HTTPS' };
  if (url.username || url.password) return { ok: false, reason: 'The endpoint must not contain credentials' };
  if (isLocalHostname(url.hostname) || isPrivateAddress(url.hostname)) {
    return { ok: false, reason: 'The endpoint must be a public host, not a loopback, private or link-local address' };
  }
  return { ok: true, url };
}

export class OutboundUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OutboundUrlError';
  }
}

export type HostLookup = (hostname: string) => Promise<ReadonlyArray<{ address: string; family: number }>>;

const defaultLookup: HostLookup = (hostname) => dnsLookup(hostname, { all: true, verbatim: true });

/**
 * Validates the URL and, for a hostname, every address it resolves to. Throws `OutboundUrlError` when the
 * target is not a public HTTPS host. Resolution narrows (but cannot fully close) a DNS-rebinding window.
 */
export async function assertPublicOutboundUrl(value: string, lookup: HostLookup = defaultLookup): Promise<void> {
  const check = validateOutboundHttpsUrl(value);
  if (!check.ok) throw new OutboundUrlError(check.reason);
  const hostname = check.url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(hostname)) return;
  const addresses = await lookup(hostname);
  if (addresses.length === 0 || addresses.some((entry) => isPrivateAddress(entry.address))) {
    throw new OutboundUrlError('The endpoint resolves to a private or local address');
  }
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

/** A `fetch` that re-validates the target of every request before sending it. */
export function createGuardedFetch(baseFetch: typeof fetch = fetch, lookup: HostLookup = defaultLookup): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    await assertPublicOutboundUrl(requestUrl(input), lookup);
    return baseFetch(input, { ...init, redirect: 'error' });
  }) as typeof fetch;
}
