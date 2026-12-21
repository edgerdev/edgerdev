import { describe, expect, it } from "vitest";
import { checkImageUrl, fetchImageGuarded, guardedLookup, isNonPublicIp, SeenImages } from "../src/lib/image-guard.js";

describe("image proxy guard (N-020)", () => {
  it.each([
    ["127.0.0.1", true], ["10.1.2.3", true], ["172.16.0.1", true], ["172.31.255.255", true], ["192.168.1.1", true], ["169.254.169.254", true],
    ["100.64.0.1", true], ["0.0.0.0", true], ["224.0.0.1", true], ["192.0.0.1", true], ["198.18.0.1", true],
    ["::1", true], ["::", true], ["fc00::1", true], ["fe80::1", true], ["::ffff:127.0.0.1", true], ["::ffff:8.8.8.8", false], ["2001:db8::1", true], ["64:ff9b::1", true], ["ff02::1", true],
    ["8.8.8.8", false], ["172.32.0.1", false], ["1.1.1.1", false], ["2606:4700::1111", false], ["not-an-ip", true],
  ])("%s non-public: %s", (ip, want) => {
    expect(isNonPublicIp(ip)).toBe(want);
  });

  it.each([
    "http://img.example/a.png", "https://user:pw@img.example/a.png", "https://img.example:8443/a.png", "https://127.0.0.1/a.png",
    "https://[::1]/a.png", "https://localhost/a.png", "https://intranet/a.png", "https://x.internal/a.png", "file:///etc/passwd", "nope",
  ])("refuses %s", (u) => {
    expect(() => checkImageUrl(u)).toThrow();
  });

  it("accepts a plain https image URL", () => {
    expect(checkImageUrl("https://images.example.com/a.png?w=10").hostname).toBe("images.example.com");
    expect(checkImageUrl("https://images.example.com:443/a.png").port).toBe("");
  });

  it("the guarded lookup refuses hosts that resolve to loopback", async () => {
    const err = await new Promise<NodeJS.ErrnoException | null>((r) => guardedLookup("localhost", {}, (e) => r(e)));
    expect(err?.code).toBe("EADDRNOTALLOWED");
    const errAll = await new Promise<NodeJS.ErrnoException | null>((r) => guardedLookup("localhost", { all: true }, (e) => r(e)));
    expect(errAll?.code).toBe("EADDRNOTALLOWED");
    const missing = await new Promise<NodeJS.ErrnoException | null>((r) => guardedLookup("does-not-exist.invalid", {}, (e) => r(e)));
    expect(missing).not.toBeNull();
  });

  it("the real fetcher refuses a loopback target with 403", async () => {
    await expect(fetchImageGuarded(new URL("https://localhost/a.png"))).rejects.toMatchObject({ status: 403 });
  });

  it("remembers a bounded set of feed images", () => {
    const s = new SeenImages(2);
    s.add("");
    s.add("a");
    s.add("b");
    s.add("a");
    s.add("c");
    expect(s.has("a")).toBe(true);
    expect(s.has("b")).toBe(false);
    expect(s.has("c")).toBe(true);
  });
});
