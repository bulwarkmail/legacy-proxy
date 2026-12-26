// What one answer of an IMAP server may hold: little until the login is
// accepted, as much as any mail or folder needs after it.

import net from "node:net";
import { afterEach, expect, it } from "vitest";
import type { ImapFlow } from "imapflow";
import { openImap } from "../../src/imap/client.js";
import type { ProviderConfig } from "../../src/util/config.js";

const MB = 1024 * 1024;
let server: net.Server;
const clients: ImapFlow[] = [];
afterEach(() => {
  for (const c of clients.splice(0)) c.close();
  server.close();
});

/** A server that accepts any login and answers the named commands with `answers`. */
async function connect(answers: Record<string, string>): Promise<ImapFlow> {
  server = net.createServer((sock) => {
    sock.on("error", () => {});
    sock.write("* OK ready\r\n");
    let buf = "";
    sock.on("data", (d) => {
      buf += d.toString("latin1");
      for (let nl = buf.indexOf("\r\n"); nl >= 0; nl = buf.indexOf("\r\n")) {
        const [tag, ...words] = buf.slice(0, nl).split(" ");
        buf = buf.slice(nl + 2);
        const verb = (words[0] === "UID" ? words[1] : words[0])!.toUpperCase();
        const plain = verb === "CAPABILITY" ? "* CAPABILITY IMAP4rev1\r\n" : verb === "SELECT" ? "* 2 EXISTS\r\n* OK [UIDVALIDITY 1] ok\r\n" : "";
        sock.write(`${answers[verb] ?? plain}${tag} OK done\r\n`, "latin1");
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as net.AddressInfo;
  const provider = { imap: { host: "127.0.0.1", port, secure: false }, smtp: { host: "127.0.0.1", port: 9, secure: false }, auth: { mech: ["PLAIN"] } } as unknown as ProviderConfig;
  const client = await openImap({ provider, creds: { mech: "PLAIN", username: "u", password: "fake-password" } });
  clients.push(client);
  return client;
}

it("gives up on a server whose first answers are far too long", async () => {
  await expect(connect({ CAPABILITY: `* CAPABILITY IMAP4rev1 ${"A".repeat(MB)}\r\n` })).rejects.toMatchObject({ code: "LineTooLarge" });
});

it("reads the search result of a large folder and a large mail", async () => {
  const uids = Array.from({ length: 200_000 }, (_, i) => 1_000_000 + i);
  const mail = "x".repeat(30 * MB);
  const client = await connect({
    SEARCH: `* SEARCH ${uids.join(" ")}\r\n`,
    FETCH: `* 1 FETCH (UID 1 BODY[] {${mail.length}}\r\n${mail})\r\n`,
  });
  const lock = await client.getMailboxLock("INBOX");
  expect(await client.search({ all: true }, { uid: true })).toHaveLength(200_000);
  const got = await client.fetchOne("1", { uid: true, source: true }, { uid: true });
  expect(got && got.source?.length).toBe(30 * MB);
  lock.release();
});
