// Delete, Undo and refused moves over JMAP, checked on the mail server over
// IMAP. Started by run.sh, which brings up Dovecot and the proxy.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { ImapFlow } from "imapflow";
import { call, login, type Proxy } from "../sieve/proxy.js";

const PROXY = process.env.PROXY_URL ?? "http://127.0.0.1:8083";

interface SetAnswer {
  updated: Record<string, null> | null;
  notUpdated: Record<string, { type: string }> | null;
}

(process.env.MOVES_IT === "1" ? describe : describe.skip)("moving messages on Dovecot", () => {
  let imap: ImapFlow;
  let proxy: Proxy;
  let folders: Record<string, string>;
  let ids: string[];

  beforeEach(async () => {
    const user = `u${randomUUID()}@example.org`;
    imap = new ImapFlow({ host: "127.0.0.1", port: 27143, secure: false, auth: { user, pass: "pass" }, logger: false });
    await imap.connect();
    for (const name of ["Trash", "Work"]) await imap.mailboxCreate(name);
    for (const n of [1, 2]) {
      await imap.append("INBOX", `Message-ID: <${n}@example.org>\r\nFrom: a@example.org\r\nSubject: m${n}\r\n\r\nhello\r\n`, ["\\Flagged"]);
    }
    proxy = await login(PROXY, user, "pass", "dovecot");
    const { list } = await call<{ list: { id: string; name: string }[] }>(proxy, "Mailbox/get", { ids: null });
    folders = Object.fromEntries(list.map((m) => [m.name.toUpperCase(), m.id]));
    ids = (await call<{ ids: string[] }>(proxy, "Email/query", { filter: { inMailbox: folders.INBOX } })).ids;
    expect(ids).toHaveLength(2);
  });

  afterEach(async () => {
    await imap.logout();
  });

  /** The flags of each message in the folder. */
  const flagsIn = async (folder: string): Promise<string[]> => {
    const lock = await imap.getMailboxLock(folder);
    try {
      await imap.noop();
      const out: string[] = [];
      if (imap.mailbox && imap.mailbox.exists === 0) return out;
      for await (const m of imap.fetch("1:*", { flags: true })) {
        out.push([...m.flags!].filter((f) => f !== "\\Recent").sort().join(" "));
      }
      return out;
    } finally {
      lock.release();
    }
  };
  const move = (which: string[], folder: string, seen: true | null) =>
    call<SetAnswer>(proxy, "Email/set", {
      update: Object.fromEntries(which.map((id) => [id, { mailboxIds: { [folders[folder]!]: true }, "keywords/$seen": seen }])),
    });

  it("deletes and undoes twice by the ids from before", async () => {
    for (let round = 0; round < 2; round++) {
      expect(Object.keys((await move(ids, "TRASH", true)).updated ?? {}).sort()).toEqual([...ids].sort());
      expect(await flagsIn("INBOX")).toEqual([]);
      expect(await flagsIn("Trash")).toEqual(["\\Flagged \\Seen", "\\Flagged \\Seen"]);
      expect(Object.keys((await move(ids, "INBOX", null)).updated ?? {}).sort()).toEqual([...ids].sort());
      expect(await flagsIn("INBOX")).toEqual(["\\Flagged", "\\Flagged"]);
      expect(await flagsIn("Trash")).toEqual([]);
    }
  });

  it("says so when the target folder is gone or a message is", async () => {
    await imap.mailboxDelete("Work");
    const refused = await move(ids, "WORK", null);
    expect(refused.updated).toBeNull();
    expect(Object.keys(refused.notUpdated ?? {}).sort()).toEqual([...ids].sort());
    expect(await flagsIn("INBOX")).toHaveLength(2);

    const lock = await imap.getMailboxLock("INBOX");
    await imap.messageDelete("1:*").finally(() => lock.release());
    const gone = await move([ids[0]!], "TRASH", true);
    expect(gone.updated).toBeNull();
    expect(gone.notUpdated?.[ids[0]!]).toMatchObject({ type: "notFound" });
    expect(await flagsIn("Trash")).toEqual([]);
  });
});
