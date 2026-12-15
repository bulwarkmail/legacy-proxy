// The ManageSieve capability probe behind the RFC 9661 session capability:
// it reads the greeting without logging in, keeps a failure as well as an
// answer, and never holds a session for a server that does not answer.

import net from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  REFRESH_MS,
  RETRY_MS,
  knownSieveCapabilities,
  resetSieveCapabilityCache,
  sieveCapabilities,
} from "../../src/sieve/capabilities.js";
import type { ProviderConfig } from "../../src/util/config.js";
import { FakeSieve } from "./fake-sieve.js";

const fake = new FakeSieve();
const provider = (port: number) =>
  ({ sieve: { host: "127.0.0.1", port, allowPlaintext: true } }) as unknown as ProviderConfig;

/** A server that counts its connections, those since closed too, and treats each with `onConnect`. */
const servers: { server: net.Server; socks: Set<net.Socket> }[] = [];
async function server(
  onConnect: (sock: net.Socket) => void,
): Promise<{ port: number; connections: () => number; closed: () => number }> {
  let connections = 0;
  let closed = 0;
  const socks = new Set<net.Socket>();
  const s = net.createServer((sock) => {
    connections++;
    socks.add(sock);
    sock.on("error", () => {});
    sock.on("close", () => closed++);
    onConnect(sock);
  });
  servers.push({ server: s, socks });
  await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
  return { port: (s.address() as net.AddressInfo).port, connections: () => connections, closed: () => closed };
}

/** Moves the clock the probe reads, leaving timers and sockets alone. */
function advance(ms: number): void {
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now + ms);
}

beforeAll(() => fake.listen());
afterAll(() => fake.close());
beforeEach(() => {
  resetSieveCapabilityCache();
  fake.commands = [];
  fake.logins = 0;
  fake.extensions = "fileinto vacation include imap4flags";
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const { server: s, socks } of servers.splice(0)) {
    for (const sock of socks) sock.destroy();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

describe("sieveCapabilities", () => {
  it("reads the greeting without logging in, once per server", async () => {
    const caps = await sieveCapabilities(provider(fake.port));
    expect(caps).toMatchObject({ implementation: "FakeSieve 1.0", maxRedirects: 4, notify: ["mailto"] });
    expect(fake.logins).toBe(0);
    fake.extensions = "fileinto";
    expect(await sieveCapabilities(provider(fake.port))).toEqual(caps);
    await vi.waitFor(() => expect(fake.commands).toEqual(["LOGOUT"]));
  });

  it("asks again once the answer is an hour old, giving the one it has meanwhile", async () => {
    const caps = await sieveCapabilities(provider(fake.port));
    fake.extensions = "fileinto";
    advance(REFRESH_MS + 1);
    expect(await sieveCapabilities(provider(fake.port))).toEqual(caps);
    await vi.waitFor(() => expect(knownSieveCapabilities(provider(fake.port))?.extensions).toEqual(["fileinto"]));
  });

  it("keeps a failure, and tries again after a delay that doubles", async () => {
    const down = await server((sock) => sock.end('BYE "down"\r\n'));
    expect(await sieveCapabilities(provider(down.port))).toBeNull();
    expect(down.connections()).toBe(1);

    expect(await sieveCapabilities(provider(down.port))).toBeNull();
    advance(RETRY_MS - 1000);
    expect(await sieveCapabilities(provider(down.port))).toBeNull();
    expect(down.connections()).toBe(1);

    advance(RETRY_MS + 1);
    await sieveCapabilities(provider(down.port));
    await vi.waitFor(() => expect(down.closed()).toBe(2));

    advance(RETRY_MS + 1);
    await sieveCapabilities(provider(down.port));
    expect(down.connections()).toBe(2);
    advance(RETRY_MS);
    await sieveCapabilities(provider(down.port));
    await vi.waitFor(() => expect(down.connections()).toBe(3));
  });

  it("does not wait for a server that never greets", async () => {
    const silent = await server(() => {});
    const started = performance.now();
    expect(await sieveCapabilities(provider(silent.port), 50)).toBeNull();
    expect(await sieveCapabilities(provider(silent.port), 50)).toBeNull();
    expect(performance.now() - started).toBeLessThan(1000);
    expect(silent.connections()).toBe(1);
  });

  it("gives the capabilities to a later session once a retry succeeds", async () => {
    let up = false;
    const flaky = await server((sock) =>
      sock.end(up ? '"IMPLEMENTATION" "Back"\r\n"SIEVE" "fileinto"\r\nOK\r\n' : 'BYE "down"\r\n'),
    );
    expect(await sieveCapabilities(provider(flaky.port))).toBeNull();
    up = true;
    advance(RETRY_MS + 1);
    await sieveCapabilities(provider(flaky.port));
    await vi.waitFor(() => expect(knownSieveCapabilities(provider(flaky.port))?.implementation).toBe("Back"));
  });

  it("has nothing for a provider without ManageSieve", async () => {
    expect(await sieveCapabilities({ sieve: null } as unknown as ProviderConfig)).toBeNull();
    expect(await sieveCapabilities(undefined)).toBeNull();
  });
});
