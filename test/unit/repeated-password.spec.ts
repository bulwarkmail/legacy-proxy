// A page left open after a password change repeats the old password. Repeats
// of a password the mail server refused are answered from memory for a while,
// so they leave the tries for the new password; every new guess still counts.

import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { LoginLimiter } from "../../src/auth/loginLimit.js";
import { attemptTag } from "../../src/auth/session.js";
import { bootProxy } from "./fake-imap.js";
import { startScriptedImap, type ScriptedImap } from "./scripted-imap.js";

const A = "198.51.100.1";
const SEC = 1000;
const MIN = 60 * SEC;

/** A limiter on a clock of its own, in front of a mail server that knows one password. */
function rig(password = "new", remember = true) {
  let t = 1_000_000;
  const limiter = new LoginLimiter({ now: () => t });
  const asked: { at: number; pass: string }[] = [];
  const server = { password, outcome: undefined as "error" | "unasked" | undefined };
  const login = async (pass: string, user = "jane") => {
    const gate = remember ? await limiter.begin(A, user, { attempt: pass }) : await limiter.begin(A, user);
    if (!gate.ok) return gate.status;
    asked.push({ at: t, pass });
    const ok = pass === server.password;
    gate.finish(server.outcome ?? (ok ? "accepted" : "refused"));
    return ok ? 200 : 401;
  };
  return { limiter, asked, server, login, wait: (ms: number) => (t += ms), now: () => t };
}

describe("a password the mail server refused", () => {
  it("leaves the new one a way in at any moment while a page repeats it", async () => {
    for (let newAt = 0; newAt <= 20 * MIN; newAt += 50 * SEC) {
      const r = rig();
      for (let s = 0; s <= 20 * MIN; s += SEC / 2) {
        expect(await r.login("old")).toBe(401);
        if (s === newAt) expect(await r.login("new")).toBe(200);
        r.wait(SEC / 2);
      }
      expect(await r.login("new")).toBe(200);
    }
  });

  it("is asked again after 30 seconds, then 1, 2 and every 4 minutes", async () => {
    const r = rig();
    for (let s = 0; s < 16 * MIN; s += SEC) {
      await r.login("old");
      r.wait(SEC);
    }
    const first = r.asked[0]!.at;
    expect(r.asked.map((a) => (a.at - first) / SEC)).toEqual([0, 30, 90, 210, 450, 690, 930]);
  });

  it("works again 30 seconds after it became valid, and after 4 minutes at most later on", async () => {
    const r = rig();
    expect(await r.login("back")).toBe(401);
    r.server.password = "back";
    r.wait(30 * SEC - 1);
    expect(await r.login("back")).toBe(401);
    r.wait(1);
    expect(await r.login("back")).toBe(200);

    r.server.password = "other";
    for (let s = 0; s < 14 * MIN; s += SEC) {
      await r.login("back");
      r.wait(SEC);
    }
    r.server.password = "back";
    let waited = 0;
    while ((await r.login("back")) !== 200) waited += r.wait(SEC) && SEC;
    expect(waited).toBeLessThanOrEqual(4 * MIN);
  });

  it("does not make room for more guesses: ten different ones hold the pair, repeats included", async () => {
    const r = rig();
    for (let i = 0; i < 10; i++) for (let n = 0; n < 3; n++) if (i < 9 || n === 0) expect(await r.login(`wrong-${i}`)).toBe(401);
    expect(r.asked).toHaveLength(10);
    for (const pass of ["wrong-0", "wrong-9", "wrong-10", "new"]) expect(await r.login(pass)).toBe(429);
  });

  it("never brings more logins for one name at one address than without the memory", async () => {
    let seed = 7;
    const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (let round = 0; round < 60; round++) {
      const [now, before] = [rig("none"), rig("none", false)];
      const guesses = 1 + rnd(25);
      const gap = [SEC, 20 * SEC, 2 * MIN][rnd(3)]!;
      for (let i = 0; i < 400; i++) {
        const guess = `guess-${rnd(guesses)}`;
        await now.login(guess);
        await before.login(guess);
        expect(now.asked.length).toBeLessThanOrEqual(before.asked.length);
        expect(now.asked.filter((a) => a.at > now.now() - 15 * MIN).length).toBeLessThanOrEqual(10);
        const ms = rnd(gap);
        now.wait(ms);
        before.wait(ms);
      }
    }
  });

  it("is remembered only when the mail server refused it", async () => {
    for (const outcome of ["error", "unasked"] as const) {
      const r = rig();
      r.server.outcome = outcome;
      await r.login("new");
      r.server.outcome = undefined;
      expect(await r.login("new")).toBe(200);
    }
  });

  it("is tried once for requests that send it at the same time; a valid one lets each go on", async () => {
    const limiter = new LoginLimiter();
    const first = await limiter.begin(A, "jane", { attempt: "old" });
    const others = Array.from({ length: 20 }, () => limiter.begin(A, "jane", { attempt: "old" }));
    if (first.ok) first.finish("refused");
    expect((await Promise.all(others)).map((g) => !g.ok && g.status)).toEqual(Array(20).fill(401));

    const valid = await limiter.begin(A, "jane", { attempt: "new" });
    const more = Array.from({ length: 5 }, () => limiter.begin(A, "jane", { attempt: "new" }));
    if (valid.ok) valid.finish("accepted");
    expect((await Promise.all(more)).map((g) => g.ok)).toEqual(Array(5).fill(true));
  });

  it("is another sign-in with another server, way of sending or access token", () => {
    const key = Buffer.alloc(32, 1);
    const creds = { mech: "PLAIN", username: "jane", password: "p" };
    const tags = [
      attemptTag(key, creds, "a", {}),
      attemptTag(key, creds, "b", {}),
      attemptTag(key, creds, "a", { b: {} }),
      attemptTag(key, { ...creds, mech: "LOGIN" }, "a", {}),
      attemptTag(key, { mech: "XOAUTH2", username: "jane", accessToken: "1" }, "a", {}),
      attemptTag(key, { mech: "XOAUTH2", username: "jane", accessToken: "2" }, "a", {}),
    ];
    expect(new Set(tags).size).toBe(tags.length);
    expect(attemptTag(key, { ...creds }, "a", {})).toBe(tags[0]);
  });
});

describe("through the proxy", () => {
  const TOOK = 400;
  let imap: ScriptedImap;
  let app: FastifyInstance;
  let dir: string;
  let trouble: "unavailable" | "contactadmin" | "drop" | undefined;
  beforeAll(async () => {
    imap = await startScriptedImap(async (_user, pass) => {
      if (trouble) return trouble;
      if (pass !== "new") await new Promise((r) => setTimeout(r, TOOK));
      return pass === "new" ? "ok" : "no";
    });
    ({ app, dir } = await bootProxy(imap as never));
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

  const header = (user: string, pass: string) => "Basic " + Buffer.from(`${user}:${pass}`).toString("base64");
  const ways = {
    "/api/login": (user: string, pass: string) => app.inject({ method: "POST", url: "/api/login", payload: { username: user, password: pass } }),
    Basic: (user: string, pass: string) => app.inject({ method: "GET", url: "/jmap/session", headers: { authorization: header(user, pass) } }),
  };

  for (const [way, send] of Object.entries(ways)) {
    it(`repeats the refusal unchanged and as slowly over ${way}, without a login`, async () => {
      const user = `${way.length}@test.local`;
      const answers = [];
      for (let i = 0; i < 3; i++) {
        const start = performance.now();
        const { statusCode, headers, body } = await send(user, "old");
        const { date: _date, ...rest } = headers;
        answers.push({ statusCode, headers: rest, body });
        expect(performance.now() - start).toBeGreaterThan(TOOK - 20);
      }
      expect(answers[0]!.statusCode).toBe(401);
      expect(answers[1]).toEqual(answers[0]);
      expect(answers[2]).toEqual(answers[0]);
      expect(imap.attempts.filter((a) => a.user === user)).toHaveLength(1);
      expect((await send(user, "new")).statusCode).toBe(200);
    });
  }

  for (const [way, send] of Object.entries(ways)) {
    it(`keeps no answer over ${way} that says nothing about the password`, async () => {
      for (const what of ["unavailable", "contactadmin", "drop"] as const) {
        const user = `${what}-${way.length}@test.local`;
        trouble = what;
        const during = await send(user, "new").finally(() => (trouble = undefined));
        expect(during.statusCode).toBe(503);
        expect((await send(user, "new")).statusCode).toBe(200);
      }
    });
  }

  it("ends the wait when the client goes away, and answers without it past the bound", async () => {
    const limiter = new LoginLimiter({ maxRepeatsWaiting: 2 });
    const server = http.createServer((_req, res) => void waits.push(limiter.waitLikeRefusal(60_000, res)));
    const waits: Promise<void>[] = [];
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const ask = () => http.get({ port: (server.address() as AddressInfo).port, host: "127.0.0.1", agent: false }).on("error", () => {});
    const clients = [ask(), ask()];
    await expect.poll(() => waits.length).toBe(2);
    clients.push(ask());
    await expect.poll(() => waits.length).toBe(3);
    await waits[2];
    clients.forEach((c) => c.destroy());
    await Promise.all(waits);
    server.close();
  }, 10_000);
});
