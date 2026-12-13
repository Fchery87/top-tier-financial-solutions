// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import {
  assertPublicOutboundUrl,
  createGuardedFetch,
  isPrivateAddress,
  validateOutboundHttpsUrl,
} from '@/lib/outbound-url-safety';

describe('validateOutboundHttpsUrl', () => {
  it.each([
    'https://api.openai.com/v1',
    'https://api.deepseek.com/anthropic',
    'https://8.8.8.8/v1',
    'https://[2606:4700:4700::1111]/v1',
  ])('accepts the public HTTPS endpoint %s', (url) => {
    expect(validateOutboundHttpsUrl(url).ok).toBe(true);
  });

  it.each([
    ['http://api.openai.com/v1', 'non-HTTPS'],
    ['ftp://api.openai.com', 'non-HTTPS'],
    ['not a url', 'unparseable'],
    ['https://localhost/v1', 'localhost'],
    ['https://foo.localhost/v1', 'localhost subdomain'],
    ['https://127.0.0.1/v1', 'loopback'],
    ['https://2130706433/v1', 'loopback as a decimal integer'],
    ['https://0.0.0.0/v1', 'unspecified'],
    ['https://10.1.2.3/v1', 'RFC1918 10/8'],
    ['https://172.16.0.1/v1', 'RFC1918 172.16/12'],
    ['https://172.31.255.255/v1', 'RFC1918 172.16/12 upper edge'],
    ['https://192.168.1.10/v1', 'RFC1918 192.168/16'],
    ['https://169.254.169.254/latest/meta-data', 'link-local metadata'],
    ['https://100.64.0.1/v1', 'carrier-grade NAT'],
    ['https://[::1]/v1', 'IPv6 loopback'],
    ['https://[::]/v1', 'IPv6 unspecified'],
    ['https://[fc00::1]/v1', 'IPv6 unique local fc00::/7'],
    ['https://[fd12:3456::1]/v1', 'IPv6 unique local fd00::/8'],
    ['https://[fe80::1]/v1', 'IPv6 link-local'],
    ['https://[::ffff:127.0.0.1]/v1', 'IPv4-mapped loopback'],
    ['https://[::ffff:10.0.0.1]/v1', 'IPv4-mapped RFC1918'],
    ['https://[::ffff:169.254.169.254]/v1', 'IPv4-mapped link-local'],
    ['https://[::127.0.0.1]/v1', 'IPv4-compatible loopback'],
    ['https://[::10.0.0.1]/v1', 'IPv4-compatible RFC1918'],
    ['https://[::169.254.169.254]/v1', 'IPv4-compatible metadata'],
    ['https://[::ffff:0:127.0.0.1]/v1', 'IPv4-translated loopback'],
    ['https://[::ffff:0:a00:1]/v1', 'IPv4-translated hex form'],
    ['https://[2002:7f00:1::1]/v1', '6to4 embedding 127.0.0.1'],
    ['https://[2002:a9fe:a9fe::]/v1', '6to4 embedding metadata'],
    ['https://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/v1', 'Teredo'],
    ['https://user:pass@api.openai.com/v1', 'embedded credentials'],
  ])('rejects %s (%s)', (url) => {
    expect(validateOutboundHttpsUrl(url).ok).toBe(false);
  });

  it('does not treat 172.32.0.1 (outside 172.16/12) as private', () => {
    expect(validateOutboundHttpsUrl('https://172.32.0.1/v1').ok).toBe(true);
  });
});

describe('isPrivateAddress', () => {
  it.each(['127.0.0.1', '10.0.0.1', '::1', '::', '::7f00:1', 'fe80::abcd', '::ffff:192.168.0.1', '::ffff:0:7f00:1', '2002:c0a8:1::1', '2001:0:1::1'])('flags %s', (address) => {
    expect(isPrivateAddress(address)).toBe(true);
  });

  it.each(['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '2606:4700::1111', '2001:4860:4860::8888'])('allows %s', (address) => {
    expect(isPrivateAddress(address)).toBe(false);
  });
});

describe('assertPublicOutboundUrl', () => {
  it('rejects a public-looking hostname that resolves to a private address', async () => {
    const lookup = vi.fn(async () => [{ address: '10.0.0.5', family: 4 }]);
    await expect(assertPublicOutboundUrl('https://rebind.example.com/v1', lookup)).rejects.toThrow(/private/i);
    expect(lookup).toHaveBeenCalledWith('rebind.example.com');
  });

  it('rejects when any resolved address is private', async () => {
    const lookup = vi.fn(async () => [{ address: '93.184.216.34', family: 4 }, { address: '::1', family: 6 }]);
    await expect(assertPublicOutboundUrl('https://mixed.example.com/v1', lookup)).rejects.toThrow();
  });

  it('accepts a hostname that resolves only to public addresses', async () => {
    const lookup = vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]);
    await expect(assertPublicOutboundUrl('https://api.example.com/v1', lookup)).resolves.toBeUndefined();
  });

  it('does not resolve an IP literal', async () => {
    const lookup = vi.fn();
    await expect(assertPublicOutboundUrl('https://8.8.8.8/v1', lookup)).resolves.toBeUndefined();
    expect(lookup).not.toHaveBeenCalled();
  });
});

describe('createGuardedFetch', () => {
  it('validates every request before delegating, and never calls fetch for a private target', async () => {
    const lookup = vi.fn(async (host: string) => [{ address: host === 'ok.example.com' ? '93.184.216.34' : '127.0.0.1', family: 4 }]);
    const baseFetch = vi.fn(async () => new Response('ok'));
    const guarded = createGuardedFetch(baseFetch as unknown as typeof fetch, lookup);

    await guarded('https://ok.example.com/v1/chat');
    expect(baseFetch).toHaveBeenCalledTimes(1);

    await expect(guarded('https://evil.example.com/v1/chat')).rejects.toThrow();
    await expect(guarded(new Request('http://ok.example.com/v1/chat'))).rejects.toThrow();
    expect(baseFetch).toHaveBeenCalledTimes(1);
  });
});
