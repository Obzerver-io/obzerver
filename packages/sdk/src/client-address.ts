// 0.33.1: who sent a request, when it matters (a sign-in, a probe, suspicious input). The connection's own address, or,
// when that is a proxy we trust, the address the proxy says it got the request from. X-Forwarded-For is read from the
// right, past trusted proxies only: everything further left was written by the caller and can be made up.
import * as net from 'node:net';
import type { IncomingMessage } from 'node:http';

export type TrustProxy = boolean | string[];

const PRIVATE = new net.BlockList();
for (const [a, n] of [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['127.0.0.0', 8], ['169.254.0.0', 16], ['100.64.0.0', 10]] as const) PRIVATE.addSubnet(a, n, 'ipv4');
for (const [a, n] of [['::1', 128], ['fc00::', 7], ['fe80::', 10]] as const) PRIVATE.addSubnet(a, n, 'ipv6');

/** An address without its port, brackets or IPv4-in-IPv6 prefix; null when it isn't one. */
export function cleanAddress(raw: string | null | undefined): string | null {
  let s = String(raw ?? '').trim();
  const port = /^\[([^\]]+)\](?::\d+)?$/.exec(s) ?? /^(\d+\.\d+\.\d+\.\d+):\d+$/.exec(s);
  if (port) s = port[1];
  s = s.replace(/^::ffff:(?=\d+\.)/i, '').replace(/%.*$/, '');
  return net.isIP(s) ? s.toLowerCase() : null;
}

const inList = (list: net.BlockList, ip: string) => list.check(ip, net.isIP(ip) === 6 ? 'ipv6' : 'ipv4');

/** Builds the address reader. Default (undefined): proxies on private networks are trusted, like a load balancer or nginx beside the app. */
export function clientAddressReader(trust: TrustProxy | undefined): (req: IncomingMessage) => string | null {
  const extra = new net.BlockList();
  for (const c of Array.isArray(trust) ? trust : []) {
    const [ip, bits] = String(c).split('/');
    const v = net.isIP(ip);
    if (!v) continue;
    if (bits) extra.addSubnet(ip, Number(bits), v === 6 ? 'ipv6' : 'ipv4'); else extra.addAddress(ip, v === 6 ? 'ipv6' : 'ipv4');
  }
  const trusted = (ip: string) => inList(PRIVATE, ip) || inList(extra, ip);
  return (req) => {
    let at = cleanAddress(req.socket?.remoteAddress);
    if (trust === false) return at;
    const h = req.headers['x-forwarded-for'];
    const hops = String(Array.isArray(h) ? h.join(',') : h ?? '').slice(0, 2000).split(',').map(cleanAddress).filter((x): x is string => !!x);
    if (trust === true) return hops[0] ?? at;
    while (hops.length && (!at || trusted(at))) at = hops.pop()!;
    return at;
  };
}
