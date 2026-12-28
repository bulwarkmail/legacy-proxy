import { describe, it, expect } from "vitest";
import { assertPublicPushTarget, isPrivateAddress } from "../../src/util/pushTarget.js";

describe("push target check", () => {
  it("flags loopback, private, link-local and mapped addresses", () => {
    for (const a of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1"])
      expect(isPrivateAddress(a), a).toBe(true);
    for (const a of ["1.1.1.1", "2606:4700::1111", "::ffff:8.8.8.8"])
      expect(isPrivateAddress(a), a).toBe(false);
  });

  it.each(["64:ff9b:1::808:808", "64:ff9b:1:7f00:0:100::", "::ffff:0:7f00:1", "::7f00:1", "::1", "::ffff:0:0:0", "::ffff:0:0:1", "::ffff:0:0:ffff", "::2", "::0.0.1.1", "64:ff9b:1::1"])("flags %s, which ends up at an address that is not public", (address) => {
    expect(isPrivateAddress(address)).toBe(true);
  });

  it("rejects URLs that resolve to private hosts", async () => {
    await expect(assertPublicPushTarget("https://127.0.0.1/x")).rejects.toThrow();
    await expect(assertPublicPushTarget("https://[::1]:8443/x")).rejects.toThrow();
    await expect(assertPublicPushTarget("https://localhost/x")).rejects.toThrow();
    await expect(assertPublicPushTarget("https://1.1.1.1/x")).resolves.toBeUndefined();
  });
});
