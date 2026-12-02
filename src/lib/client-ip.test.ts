import { describe, expect, test } from "@jest/globals";
import { clientKey } from "./client-ip.ts";

describe("clientKey", () => {
  test("keeps IPv4 as is, including IPv4 written as IPv6", () => {
    expect(clientKey("203.0.113.7")).toBe("203.0.113.7");
    expect(clientKey("::ffff:203.0.113.7")).toBe("203.0.113.7");
  });

  test("groups IPv6 by its /56, however the address is written", () => {
    const key = "2001:db8:1:0::/56";
    expect(clientKey("2001:db8:1:2::1")).toBe(key);
    expect(clientKey("2001:0db8:0001:0002:ffff:eeee:dddd:cccc")).toBe(key);
    expect(clientKey("2001:DB8:1:ff:0:0:0:abc")).toBe(key);
    // Another /56 in the same /48 is a different client.
    expect(clientKey("2001:db8:1:100::1")).toBe("2001:db8:1:100::/56");
    expect(clientKey("2001:db8:2::1")).not.toBe(key);
  });

  test("handles short forms, zone ids and dotted IPv4 tails", () => {
    expect(clientKey("::1")).toBe("0:0:0:0::/56");
    expect(clientKey("fe80::1%en0")).toBe("fe80:0:0:0::/56");
    expect(clientKey("64:ff9b::192.0.2.33")).toBe("64:ff9b:0:0::/56");
  });

  test("falls back to the raw value, or 'unknown' when there is none", () => {
    expect(clientKey(undefined)).toBe("unknown");
    expect(clientKey("not-an-ip")).toBe("not-an-ip");
  });
});
