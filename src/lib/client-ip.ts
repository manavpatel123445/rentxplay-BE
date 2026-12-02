import { isIPv4, isIPv6 } from "node:net";

/**
 * The rate-limit key for a client address. IPv4 is used as is. IPv6 is grouped by its /56
 * network: providers hand each customer at least a /64 and often a /56, so one attacker can pick
 * from billions of addresses and would otherwise get a fresh limit for every request.
 */
export function clientKey(ip: string | undefined): string {
  if (!ip) return "unknown";
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip)?.[1];
  if (mapped !== undefined) return mapped;
  if (isIPv4(ip) || !isIPv6(ip)) return ip;
  const [a = "0", b = "0", c = "0", d = "0"] = ipv6Groups(ip);
  // /56 = the first three groups plus the high byte of the fourth.
  const high = (parseInt(d, 16) & 0xff00).toString(16);
  return `${a}:${b}:${c}:${high}::/56`;
}

/** The 8 groups of an IPv6 address, without leading zeros ("2001:db8::1" → 2001,db8,0,…,1). */
function ipv6Groups(ip: string): string[] {
  let address = ip.split("%")[0] ?? ip; // drop a zone id like %en0
  // A dotted IPv4 tail (64:ff9b::1.2.3.4) is two groups.
  const tail = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
  if (tail) {
    const [a, b, c, d] = tail.slice(1).map(Number);
    const hi = (((a ?? 0) << 8) | (b ?? 0)).toString(16);
    const lo = (((c ?? 0) << 8) | (d ?? 0)).toString(16);
    address = `${address.slice(0, tail.index)}${hi}:${lo}`;
  }
  const [head = "", rest] = address.split("::");
  const left = head ? head.split(":") : [];
  if (rest === undefined) return left.map(normalise);
  const right = rest ? rest.split(":") : [];
  const zeros = Array.from({ length: 8 - left.length - right.length }, () => "0");
  return [...left, ...zeros, ...right].map(normalise);
}

const normalise = (group: string) => parseInt(group, 16).toString(16);
