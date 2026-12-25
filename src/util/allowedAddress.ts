// Addresses the proxy never connects to for a mail server someone typed on
// its page: link-local ones and the others where clouds keep the metadata
// service of their machines, which hands out credentials to whoever asks.
// Private addresses are fine, mail servers live there.
//
// The check sits in the lookup of the connection itself, so what is checked
// is what is connected to, however often the name changes its address. All
// addresses of a name are handed to Node, which tries them in turn.

import dns from "node:dns";
import net, { type LookupFunction } from "node:net";
import { embeddedIPv4 } from "./pushTarget.js";

const never = new net.BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["169.254.0.0", 16],
  ["224.0.0.0", 3],
  // Alibaba Cloud, Azure and Oracle Cloud keep theirs outside link-local space.
  ["100.100.100.200", 32],
  ["168.63.129.16", 32],
  ["192.0.0.192", 32],
] as const)
  never.addSubnet(address, prefix, "ipv4");
for (const [address, prefix] of [
  ["::", 128],
  ["fe80::", 10],
  ["ff00::", 8],
  // AWS and Google Cloud over IPv6.
  ["fd00:ec2::254", 128],
  ["fd20:ce::254", 128],
] as const)
  never.addSubnet(address, prefix, "ipv6");

/** True for an address the proxy never connects to, also as the IPv4 part of an IPv6 one. */
export function isBlockedAddress(address: string): boolean {
  const plain = address.replace(/%.*$/, "");
  if (net.isIPv4(plain)) return never.check(plain, "ipv4");
  if (!net.isIPv6(plain)) return true;
  return never.check(plain, "ipv6") || embeddedIPv4(plain).some((v4) => never.check(v4, "ipv4"));
}

export const ADDRESS_BLOCKED = "ADDRESS_BLOCKED";
export const blockedAddress = (host: string): Error =>
  Object.assign(new Error(`${host} points to an address the proxy never connects to`), { code: ADDRESS_BLOCKED });

export type Resolve = (host: string) => Promise<{ address: string; family: number }[]>;
export const resolveHost: Resolve = async (host) =>
  net.isIP(host) ? [{ address: host, family: net.isIP(host) }] : dns.promises.lookup(host, { all: true });

/** The `lookup` for a connection to a mail server typed on the page. An error when any address is a blocked one. */
export function checkedLookup(resolve: Resolve = resolveHost): LookupFunction {
  return ((host: string, options: { all?: boolean; family?: number | string }, done: (...args: unknown[]) => void) => {
    resolve(host).then(
      (all) => {
        if (all.some((a) => isBlockedAddress(a.address))) return done(blockedAddress(host));
        const wanted = options.family === 4 || options.family === 6 ? all.filter((a) => a.family === options.family) : all;
        const first = wanted[0];
        if (!first) return done(Object.assign(new Error(`${host} has no address`), { code: "ENOTFOUND" }));
        if (options.all) done(null, wanted);
        else done(null, first.address, first.family);
      },
      (e: Error & { code?: string }) => done(Object.assign(e, { code: e.code ?? "ENOTFOUND" })),
    );
  }) as LookupFunction;
}

/**
 * What to add to the options of a connection to `host`. An address written as
 * a number is never looked up, so it is checked here.
 */
export function checkedConnection(host: string, resolve?: Resolve): { lookup: LookupFunction; autoSelectFamily: true } {
  const literal = host.replace(/^\[(.*)\]$/, "$1");
  if (net.isIP(literal) && isBlockedAddress(literal)) throw blockedAddress(host);
  return { lookup: checkedLookup(resolve), autoSelectFamily: true };
}
