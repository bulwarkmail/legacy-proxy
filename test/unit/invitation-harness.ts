// Shared by the invitation specs: a CalDAV server on globalThis.fetch, an SMTP
// server that records what it is given, a store with one account
// (anna@corp.example) and an IMAP pool that keeps what is filed in Sent.
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterAll, afterEach, beforeAll, beforeEach, vi } from "vitest";
import { simpleParser } from "mailparser";
import { resetCardDavCaches } from "../../src/carddav/client.js";
import { resetCalDavCaches } from "../../src/caldav/client.js";
import { calendarEventSet } from "../../src/jmap/methods/calendars.js";
import { encodeBlobId, encodeEmailId } from "../../src/mapping/ids.js";
import type { ImapPool } from "../../src/imap/pool.js";
import { setPatience } from "../../src/smtp/submit.js";
import { Store, type AccountRow } from "../../src/state/store.js";
import type { InvitationSender, ProviderConfig } from "../../src/util/config.js";

export const ME = "anna@corp.example";

/** What the servers do; back to these before each test. */
const usual = {
  /** The DAV header of OPTIONS; null for none. */
  dav: "1, 2, 3, calendar-access" as string | null,
  /** Addresses refused at RCPT TO, with the reply. */
  refuse: new Map<string, string>(),
  /** How many refusals it takes until such an address is accepted. */
  refusals: Infinity,
  /** The greeting, and the reply to MAIL FROM. */
  greeting: "220 test ESMTP",
  takesSender: "250 ok",
  /** Closes every connection at once. */
  down: false,
  /** Takes connections and says nothing. */
  silent: false,
  /** The calendar can only be read. */
  readOnly: false,
  /** caldav.invitations of the provider. */
  sender: undefined as InvitationSender | undefined,
  /** Recipients in an hour. */
  perHour: undefined as number | undefined,
  /** The account has no mail server for sending. */
  noSmtp: false,
  /** Closes the connection once it has the message, without an answer. */
  hangUp: false,
  /** How often it does. */
  hangUps: Infinity,
  /** The reply to a message, when it isn't taken. */
  rejects: null as string | null,
  /** With a faked clock: how much later a refusal at RCPT TO or a hang-up comes. */
  late: 0,
  /** Status of a PUT, when it isn't done, and of which file when only of one. */
  putFails: null as number | null,
  putFailsFor: null as string | null,
  /** The user's addresses on the calendar server. */
  aliases: [] as string[],
  /** The mail server hands out no headers of a mail. */
  noHeaders: false,
  /** Somebody deleted the mail. */
  mailGone: false,
  /** The client is a webmail from before the proxy sent invitations. */
  oldClient: false,
};
export const servers = { ...usual };
export const files = new Map<string, { data: string; etag: string }>();
export const puts: Record<string, string>[] = [];
export const deletes: Record<string, string>[] = [];
export const mails: { from: string; to: string[]; raw: string }[] = [];
/** Connections the mail server took. */
export const connections = { n: 0 };
export const filed: { folder: string; raw: string }[] = [];
/** The mail CalendarEvent/takeOver and /parse read: its From header, the lines above that, and its calendar part. */
export const inbox = { from: "", ics: "", more: "" };

let smtp: net.Server;
let dir: string;
export let store: Store;
export let account: AccountRow;
let provider: ProviderConfig;

const client = {
  getMailboxLock: async () => ({ release: () => {} }),
  append: async (folder: string, raw: Buffer) => (filed.push({ folder, raw: raw.toString("utf8") }), { uid: 1 }),
  fetchOne: async () => !servers.mailGone && ({ headers: servers.noHeaders ? undefined : Buffer.from(`${inbox.more}From: ${inbox.from}\r\n\r\n`) }),
  download: async () => ({ content: Readable.from([Buffer.from(inbox.ics)]) }),
};
const pool = { withConnection: (_a: unknown, _r: unknown, fn: (c: unknown) => unknown) => fn(client) } as unknown as ImapPool;
export const ctx = () => ({
  account, creds: { mech: "PLAIN" as const, username: ME, password: "pw" }, store, pool, invitationsPerHour: servers.perHour, explainsRefusals: !servers.oldClient,
  provider: { ...provider, ...(servers.noSmtp ? { smtp: null as never } : {}), caldav: { ...provider.caldav!, invitations: servers.sender } },
});

/** A new blobId each time, as a mail part's bytes are cached. */
let uid = 0;
export const mailPart = () => encodeBlobId(encodeEmailId({ accountIdx: account.id, mailboxIdx: 1, uidvalidity: 1, uid: ++uid }), "2");

const ms = (body: string) => new Response(`<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">${body}</D:multistatus>`, { status: 207 });
const answer = (href: string, prop: string) => `<D:response><D:href>${href}</D:href><D:propstat><D:prop>${prop}</D:prop></D:propstat></D:response>`;
let etag = 0;

async function dav(url: string, init: RequestInit): Promise<Response> {
  const { pathname } = new URL(url);
  const headers = init.headers as Record<string, string>;
  const body = String(init.body ?? "");
  const file = files.get(pathname);
  switch (init.method) {
    case "OPTIONS":
      return new Response(null, { status: 200, headers: servers.dav === null ? {} : { DAV: servers.dav } });
    case "PROPFIND":
      if (pathname === "/cal/") return ms(answer("/cal/work/", `<D:resourcetype><D:collection/><C:calendar/></D:resourcetype><D:displayname>Work</D:displayname>${servers.readOnly ? "<D:current-user-privilege-set><D:privilege><D:read/></D:privilege></D:current-user-privilege-set>" : ""}<D:sync-token>t${etag}</D:sync-token>`));
      return ms(answer("/dav/", `<D:current-user-principal><D:href>/dav/</D:href></D:current-user-principal><C:calendar-home-set><D:href>/cal/</D:href></C:calendar-home-set><C:calendar-user-address-set>${servers.aliases.map((a) => `<D:href>mailto:${a}</D:href>`).join("")}</C:calendar-user-address-set>`));
    case "REPORT": {
      const wanted = body.includes("calendar-multiget") ? [...body.matchAll(/<D:href>([^<]+)</g)].map((m) => decodeURIComponent(m[1]!)) : [...files.keys()];
      return ms(wanted.filter((h) => files.has(h)).map((h) => {
        const f = files.get(h)!;
        return answer(h, `<D:getetag>${f.etag}</D:getetag><C:calendar-data>${f.data.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</C:calendar-data>`);
      }).join(""));
    }
    case "PUT":
      puts.push(headers);
      if (servers.putFails && (!servers.putFailsFor || pathname.includes(servers.putFailsFor))) return new Response("", { status: servers.putFails });
      if ((headers["If-None-Match"] === "*" && file) || (headers["If-Match"] && headers["If-Match"] !== file?.etag)) return new Response("", { status: 412 });
      files.set(pathname, { data: body, etag: `"${++etag}"` });
      return new Response(null, { status: 201 });
    case "DELETE":
      deletes.push(headers);
      return new Response(null, { status: files.delete(pathname) ? 204 : 404 });
  }
  return new Response("", { status: 404 });
}

export function useInvitationHarness(): void {
  beforeAll(async () => {
    smtp = net.createServer((sock) => {
      let buf = "";
      let mail: { from: string; to: string[]; raw: string } | null = null;
      let data = false;
      sock.on("error", () => {});
      connections.n++;
      if (servers.down) return sock.destroy();
      if (servers.silent) return;
      sock.write(`${servers.greeting}\r\n`);
      sock.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        for (;;) {
          const end = buf.indexOf(data ? "\r\n.\r\n" : "\r\n");
          if (end < 0) return;
          const line = buf.slice(0, end);
          buf = buf.slice(end + (data ? 5 : 2));
          if (data) {
            data = false;
            if (servers.rejects) {
              sock.write(`${servers.rejects}\r\n`);
              continue;
            }
            mails.push({ ...mail!, raw: line });
            if (servers.hangUp && --servers.hangUps >= 0) {
              if (servers.late) vi.setSystemTime(Date.now() + servers.late);
              return sock.destroy();
            }
            sock.write("250 queued\r\n");
            continue;
          }
          const address = /<(.*?)>/.exec(line)?.[1] ?? "";
          if (/^EHLO/i.test(line)) sock.write("250-test\r\n250 AUTH PLAIN\r\n");
          else if (/^AUTH/i.test(line)) sock.write("235 ok\r\n");
          else if (/^MAIL/i.test(line)) (mail = { from: address, to: [], raw: "" }), sock.write(`${servers.takesSender}\r\n`);
          else if (/^RCPT/i.test(line)) {
            const no = servers.refuse.get(address);
            if (no && --servers.refusals <= 0) servers.refuse.clear();
            if (!no) mail!.to.push(address);
            else if (servers.late) vi.setSystemTime(Date.now() + servers.late);
            sock.write(`${no ?? "250 ok"}\r\n`);
          } else if (/^DATA/i.test(line)) (data = true), sock.write("354 go\r\n");
          else sock.write("250 ok\r\n");
        }
      });
    });
    await new Promise<void>((r) => smtp.listen(0, "127.0.0.1", r));
    provider = {
      imap: { host: "imap.test", port: 993 },
      smtp: { host: "127.0.0.1", port: (smtp.address() as net.AddressInfo).port, secure: false },
      sieve: null,
      carddav: null,
      caldav: { host: "dav.example", port: 443, secure: true },
      auth: { mech: ["PLAIN"] },
    } as unknown as ProviderConfig;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "lproxy-invite-"));
    store = new Store(dir);
    account = store.upsertAccount({ slug: `generic:${ME}`, kind: "generic", host: "imap.test", username: ME, vault: crypto.randomBytes(8) });
    store.db.prepare(`INSERT INTO mailbox(account_id, name, role) VALUES(?, 'INBOX', 'inbox'), (?, 'Sent', 'sent')`).run(account.id, account.id);
  });
  beforeEach(() => {
    setPatience(null);
    Object.assign(servers, usual, { refuse: new Map() });
    resetCardDavCaches();
    resetCalDavCaches();
    files.clear();
    store.db.exec("DELETE FROM invitation_mail; DELETE FROM invited_guest; DELETE FROM identity_extra");
    connections.n = 0;
    puts.length = deletes.length = mails.length = filed.length = 0;
    vi.stubGlobal("fetch", dav);
  });
  afterEach(() => vi.unstubAllGlobals());
  afterAll(async () => {
    await new Promise<void>((r) => smtp.close(() => r()));
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

/** The guests of the event `uid` got their invitation from here. */
export const wereInvited = (uid: string, ...guests: string[]) => store.putInvitedGuests(account.id, uid, guests, null);
/** How many guests of all events are remembered. */
export const remembered = () => (store.db.prepare("SELECT COUNT(*) AS n FROM invited_guest").get() as { n: number }).n;
/** Sets the time of all remembered messages back. */
export const wait = (ms: number) => store.db.prepare("UPDATE invitation_mail SET at = at - ?").run(ms);

type SetArgs = Omit<Parameters<typeof calendarEventSet>[0], "accountId">;
export const set = (args: SetArgs, asked = true) => calendarEventSet({ accountId: String(account.id), sendSchedulingMessages: asked, ...args }, ctx());
/** What `notTold` says, in English. */
export const said = (reasons: { description: string }[] | undefined) => (reasons ?? []).map((r) => r.description).join("; ");
/** The id of the event in the calendar's file `name`. */
export const idOf = (name: string) => Buffer.from(`/cal/work/\n/cal/work/${name}.ics`).toString("base64url");
export const stored = (name: string) => files.get(`/cal/work/${name}.ics`)?.data.replace(/\r\n /g, "");
export const keep = (name: string, ics: string) => files.set(`/cal/work/${name}.ics`, { data: ics, etag: `"${++etag}"` });

/** The calendar data of a recorded mail, unfolded, and its headers. */
export async function read(mail: { raw: string }) {
  const m = await simpleParser(mail.raw);
  const part = m.attachments.find((a) => a.contentType === "text/calendar");
  return { subject: m.subject, from: m.from?.value[0], to: (Array.isArray(m.to) ? m.to : [m.to!]).flatMap((t) => t.value.map((v) => v.address)), text: m.text, ics: part!.content.toString("utf8").replace(/\r\n /g, "") };
}

export const guest = (email: string, more: Record<string, unknown> = {}) => ({
  "@type": "Participant", name: "", email, calendarAddress: `mailto:${email}`, roles: { attendee: true }, participationStatus: "needs-action", expectReply: true, scheduleAgent: "server", kind: "individual", ...more,
});
/** A meeting of ME with these guests, as the webmail creates one. */
export const meeting = (guests: string[], more: Record<string, unknown> = {}) => ({
  uid: "m1", title: "Planning", start: "2027-01-04T10:00:00", timeZone: "Europe/Berlin", duration: "PT1H",
  participants: { o: { ...guest(ME), roles: { owner: true }, participationStatus: "accepted", expectReply: false }, ...Object.fromEntries(guests.map((g, i) => [`g${i}`, guest(g)])) },
  ...more,
});
/** The participants of the stored event with other guests, as the webmail's editor writes them. */
export const withGuests = (guests: string[]) => ({ participants: meeting(guests).participants });
