// The login hold on an address and user name applies before anything answers
// a Basic header: a header validated earlier from another address, and a
// login for the same header that is still running, are answered 429 from the
// held address too. The user's own client on another address is a different
// pair and keeps working. While only the address is held, a login validated in
// the last five minutes keeps working from it if that address signed in as the
// user before, and other passwords for the same user still count.

import fs from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { bootProxy, startFakeImap, type FakeImap } from "./fake-imap.js";

let imap: FakeImap;
let app: FastifyInstance;
let dir: string;
/** What the proxy logged as warnings since its start. */
const warnings: string[] = [];
beforeAll(async () => {
  imap = await startFakeImap({
    "xia@test.local": "right-password",
    "yan@test.local": "right-password",
    "zoe@test.local": "right-password",
    "abe@test.local": "right-password",
    "ben@test.local": "right-password",
    "cat@test.local": "right-password",
    "dan@test.local ": "right-password",
  });
  ({ app, dir } = await bootProxy(imap));
  const { log } = await import("../../src/util/log.js");
  vi.spyOn(log, "warn").mockImplementation(((...args: unknown[]) => {
    warnings.push(String(args[1]));
  }) as typeof log.warn);
}, 60_000);
afterAll(async () => {
  await app.close();
  await imap.close();
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* left for the OS temp cleanup */
  }
});

const session = (user: string, pass: string, remoteAddress: string) =>
  app.inject({
    method: "GET",
    url: "/jmap/session",
    headers: { authorization: "Basic " + Buffer.from(`${user}:${pass}`).toString("base64") },
    remoteAddress,
  });

describe("a held address and a Basic header validated elsewhere", () => {
  it("answers the right password from the held address with 429, like every other attempt", async () => {
    // The user's client, at home.
    expect((await session("xia@test.local", "right-password", "192.0.2.10")).statusCode).toBe(200);
    // Another address: ten wrong passwords, then held.
    for (let i = 0; i < 10; i++) expect((await session("xia@test.local", `wrong-${i}`, "198.51.100.66")).statusCode).toBe(401);
    const loginsAtHold = imap.logins;
    const answers: number[] = [];
    for (let i = 0; i < 200; i++) answers.push((await session("xia@test.local", `wrong-more-${i}`, "198.51.100.66")).statusCode);
    expect(answers.every((s) => s === 429)).toBe(true);
    expect(imap.logins).toBe(loginsAtHold);
    expect((await session("xia@test.local", "right-password", "198.51.100.66")).statusCode).toBe(429);
    // The user's own client is a different pair.
    expect((await session("xia@test.local", "right-password", "192.0.2.10")).statusCode).toBe(200);
  });

  it("does not let a held address join a login for the same header that is still running", async () => {
    for (let i = 0; i < 10; i++) expect((await session("yan@test.local", `wrong-${i}`, "198.51.100.77")).statusCode).toBe(401);
    // The user's client starts a login; the held address sends the same header while it runs.
    const [mine, held] = await Promise.all([
      session("yan@test.local", "right-password", "192.0.2.20"),
      session("yan@test.local", "right-password", "198.51.100.77"),
    ]);
    expect(mine.statusCode).toBe(200);
    expect(held.statusCode).toBe(429);
  });
});

/** Wrong passwords for 50 user names, one each: the address is held, no pair is. */
const holdAddress = async (address: string) => {
  for (let i = 0; i < 50; i++) expect((await session(`nobody${i}@test.local`, "wrong", address)).statusCode).toBe(401);
};

describe("a held address that several users share", () => {
  it("keeps a login validated just before working and holds every other one", async () => {
    const shared = "203.0.113.5";
    expect((await session("zoe@test.local", "right-password", shared)).statusCode).toBe(200);
    await holdAddress(shared);
    const loginsAtHold = imap.logins;
    for (let i = 0; i < 20; i++) expect((await session("zoe@test.local", "right-password", shared)).statusCode).toBe(200);
    // Never validated here, so it would need a login at the mail server.
    expect((await session("abe@test.local", "right-password", shared)).statusCode).toBe(429);
    expect(imap.logins).toBe(loginsAtHold);
  });

  it("counts wrong passwords for the same user and then holds the right one too", async () => {
    const shared = "203.0.113.6";
    expect((await session("zoe@test.local", "right-password", shared)).statusCode).toBe(200);
    await holdAddress(shared);
    const loginsAtHold = imap.logins;
    for (let i = 0; i < 9; i++) expect((await session("zoe@test.local", `wrong-${i}`, shared)).statusCode).toBe(401);
    expect((await session("zoe@test.local", "right-password", shared)).statusCode).toBe(200);
    expect((await session("Zoe@Test.Local", "wrong-9", shared)).statusCode).toBe(401);
    expect((await session("zoe@test.local", "right-password", shared)).statusCode).toBe(429);
    expect(imap.logins).toBe(loginsAtHold + 10);
    // From another address the user is a different pair.
    expect((await session("zoe@test.local", "right-password", "192.0.2.30")).statusCode).toBe(200);
  });

  it("answers a login validated only from another address like a wrong password", async () => {
    const other = "203.0.113.10";
    await holdAddress(other);
    // The user's own client, before and after.
    expect((await session("cat@test.local", "right-password", "192.0.2.40")).statusCode).toBe(200);
    expect((await session("cat@test.local", "wrong", other)).statusCode).toBe(429);
    expect((await session("cat@test.local", "right-password", other)).statusCode).toBe(429);
    expect((await session("cat@test.local", "right-password", "192.0.2.40")).statusCode).toBe(200);
  });

  it("counts wrong passwords for a user name validated with a space after it", async () => {
    const shared = "203.0.113.11";
    expect((await session("dan@test.local ", "right-password", shared)).statusCode).toBe(200);
    await holdAddress(shared);
    for (let i = 0; i < 10; i++) expect((await session("dan@test.local ", `wrong-${i}`, shared)).statusCode).toBe(401);
    expect((await session("dan@test.local ", "right-password", shared)).statusCode).toBe(429);
  });

  it("asks the mail server again once the validation is more than five minutes old", async () => {
    const shared = "203.0.113.7";
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(start);
      expect((await session("ben@test.local", "right-password", shared)).statusCode).toBe(200);
      await holdAddress(shared);
      expect((await session("ben@test.local", "right-password", shared)).statusCode).toBe(200);
      vi.setSystemTime(start + 6 * 60_000);
      const before = imap.logins;
      expect((await session("ben@test.local", "right-password", shared)).statusCode).toBe(200);
      expect(imap.logins).toBe(before + 1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the log without TRUST_PROXY", () => {
  it("names the setting once, however many addresses are held", async () => {
    await holdAddress("203.0.113.8");
    await holdAddress("203.0.113.9");
    for (let i = 0; i < 5; i++) expect((await session("abe@test.local", "right-password", "203.0.113.9")).statusCode).toBe(429);
    expect(warnings.filter((w) => w.includes("TRUST_PROXY"))).toHaveLength(1);
  });
});
