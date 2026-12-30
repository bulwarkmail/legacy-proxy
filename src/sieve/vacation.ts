// Read/write the vacation autoresponder via ManageSieve. We persist all the
// JMAP-visible fields (subject, textBody, htmlBody, fromDate, toDate) by
// generating a Sieve script with structured marker comments, then parse those
// markers back on read. This keeps state in the user's mail provider rather
// than another local database — the right place for it.

import { SieveCommandError, isNonexistent, type SieveClient, type SieveScriptInfo } from "./client.js";
import { activateScript, canInclude, keepIncluded, leaveSlot, listScripts, runsIncluded, scriptRenamed, storeIncluded } from "./scripts.js";
import { JmapError } from "../jmap/errors.js";
import { htmlToText } from "../util/htmlText.js";
import { log } from "../util/log.js";

export interface VacationProps {
  isEnabled: boolean;
  fromDate?: string | null;
  toDate?: string | null;
  subject?: string | null;
  textBody?: string | null;
  htmlBody?: string | null;
}

/**
 * The responder's script, under the name Stalwart gives it up to 1.1, which
 * clients written against it look for. RFC 9661 §4 has SieveScript/get show
 * it and SieveScript/set activate it, never change or destroy it. A client
 * that narrows who is answered includes it from its own script with
 * `include :personal :optional "vacation"`.
 */
export const VACATION_SCRIPT_NAME = "vacation";

/**
 * The other name the responder's script is found under: accounts hold one
 * written by a proxy that called it so, and it is the name used while
 * another client's script holds `vacation`.
 */
export const LEGACY_VACATION_SCRIPT_NAME = "bulwark-vacation";

/**
 * Whether `name` is one SieveScript/set may not give a script: the
 * responder's two names, `vacation` in any case as Stalwart refuses it.
 */
export function isVacationName(name: string): boolean {
  return name.toLowerCase() === VACATION_SCRIPT_NAME || name === LEGACY_VACATION_SCRIPT_NAME;
}

/** Whether a script body is one this module wrote. */
export function isResponderScript(body: string): boolean {
  return /^#\s*bulwark-vacation:\s*(?:enabled|disabled)\s*$/m.test(body);
}

/** Whether a script this module wrote carries the vacation action. */
function carriesAction(body: string): boolean {
  return /^#\s*bulwark-vacation:\s*enabled\s*$/m.test(body);
}

/** Where the responder's script is among an account's scripts. */
export interface Responder {
  /** The name it is stored under; null when it has not been written. */
  name: string | null;
  /** Its body; null when there is none or it cannot be read. */
  body: string | null;
  /** Why the body cannot be read, when the script is listed. */
  unreadable?: unknown;
  /**
   * The name it belongs under: `vacation`, the old name while a script the
   * responder did not write holds `vacation`, and null when such scripts
   * hold both.
   */
  target: string | null;
}

/**
 * Whether the script `name` is the responder's, with its body. A script is
 * the responder's by its marker line, not by its name: another client may
 * have stored one under either name. One that is listed but cannot be read
 * is taken as the responder's.
 */
async function ownScript(
  client: SieveClient,
  list: SieveScriptInfo[],
  name: string,
): Promise<{ exists: boolean; owned: boolean; body: string | null; unreadable?: unknown }> {
  if (!list.some((s) => s.name === name)) return { exists: false, owned: false, body: null };
  try {
    const body = await client.getScript(name);
    return { exists: true, owned: isResponderScript(body), body };
  } catch (e) {
    if (isNonexistent(e)) return { exists: false, owned: false, body: null };
    return { exists: true, owned: true, body: null, unreadable: e };
  }
}

/** Finds the responder's script in a listing. Names are compared as the server stores them, case included. */
export async function findResponder(client: SieveClient, list: SieveScriptInfo[]): Promise<Responder> {
  const reserved = await ownScript(client, list, VACATION_SCRIPT_NAME);
  if (reserved.owned) {
    return { name: VACATION_SCRIPT_NAME, body: reserved.body, unreadable: reserved.unreadable, target: VACATION_SCRIPT_NAME };
  }
  const legacy = await ownScript(client, list, LEGACY_VACATION_SCRIPT_NAME);
  if (legacy.owned) {
    return {
      name: LEGACY_VACATION_SCRIPT_NAME,
      body: legacy.body,
      unreadable: legacy.unreadable,
      target: reserved.exists ? LEGACY_VACATION_SCRIPT_NAME : VACATION_SCRIPT_NAME,
    };
  }
  const target = !reserved.exists ? VACATION_SCRIPT_NAME : !legacy.exists ? LEGACY_VACATION_SCRIPT_NAME : null;
  return { name: null, body: null, target };
}

/**
 * Moves the responder's script from its old name to `vacation` when that
 * name is free, active if it was, and returns the listing and the responder
 * as they then stand. Without RENAMESCRIPT (a server that announces no
 * VERSION, RFC 5804 §1.7) the script is copied, activated and the old one
 * deleted, as §2.11 describes. A move the server refuses leaves the script
 * where it is, which the returned responder says; `wrote` tells whether the
 * account's scripts were touched.
 */
export async function moveLegacyResponder(
  client: SieveClient,
  list: SieveScriptInfo[],
): Promise<{ list: SieveScriptInfo[]; responder: Responder; wrote: boolean }> {
  const responder = await findResponder(client, list);
  if (responder.name !== LEGACY_VACATION_SCRIPT_NAME || responder.target !== VACATION_SCRIPT_NAME) {
    return { list, responder, wrote: false };
  }
  let wrote = false;
  try {
    if (client.supportsRename()) {
      await client.renameScript(LEGACY_VACATION_SCRIPT_NAME, VACATION_SCRIPT_NAME);
      wrote = true;
    } else if (responder.body !== null) {
      await client.putScript(VACATION_SCRIPT_NAME, responder.body);
      wrote = true;
      try {
        if (list.some((s) => s.name === LEGACY_VACATION_SCRIPT_NAME && s.active)) await activateScript(client, VACATION_SCRIPT_NAME);
      } catch (e) {
        // Two copies with the old one still running would read as a responder that is off.
        await client.deleteScript(VACATION_SCRIPT_NAME).catch(() => undefined);
        throw e;
      }
      await client.deleteScript(LEGACY_VACATION_SCRIPT_NAME);
    }
    if (wrote) await scriptRenamed(client, LEGACY_VACATION_SCRIPT_NAME, VACATION_SCRIPT_NAME);
  } catch (e) {
    if (!(e instanceof SieveCommandError)) throw e;
    if (!isNonexistent(e)) log.warn({ err: e.message }, "vacation: the responder's script stays under its old name");
  }
  const now = await listScripts(client);
  return { list: now, responder: await findResponder(client, now), wrote };
}

/**
 * The listing and the responder as a write finds them: the responder's
 * script under `vacation` where that is free (see moveLegacyResponder),
 * and out of the active slot where the server offers `include`. A script
 * that holds the slot there is given a master that includes it and the
 * script it took the slot from, so that both run.
 */
export async function settleResponder(
  client: SieveClient,
  list: SieveScriptInfo[],
): Promise<{ list: SieveScriptInfo[]; responder: Responder; wrote: boolean }> {
  const moved = await moveLegacyResponder(client, list);
  const { name, body } = moved.responder;
  if (name === null || !moved.list.some((s) => s.active && s.name === name)) return moved;
  if (!(await leaveSlot(client, name, body === null ? null : readMarker(body, "previous")))) return moved;
  const now = await listScripts(client);
  return { list: now, responder: await findResponder(client, now), wrote: true };
}

// The instants a UTC date part can write as "yyyy-mm-dd": years 0000 to 9999.
const MIN_DATE_MS = Date.parse("0000-01-01T00:00:00.000Z");
const MAX_DATE_MS = Date.parse("9999-12-31T23:59:59.999Z");

/** A JMAP UTCDate as Sieve "date" and "time" parts in UTC; throws invalidProperties if it isn't one. */
function utcParts(value: string, property: string): { date: string; time: string; ms: number } {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || ms < MIN_DATE_MS || ms > MAX_DATE_MS) {
    throw new JmapError("invalidProperties", `${property} is not a valid date`, { properties: [property] });
  }
  const iso = new Date(ms).toISOString();
  return { date: iso.slice(0, 10), time: iso.slice(11, 19), ms };
}

// RFC 5260 `currentdate` tests in UTC. The "date" (yyyy-mm-dd) and "time"
// (hh:mm:ss) parts have a fixed width, so comparing them as strings with the
// relational extension (RFC 5231) compares the instants.
function nowAtOrAfter(p: { date: string; time: string }): string {
  return (
    `anyof (currentdate :zone "+0000" :value "gt" "date" "${p.date}", ` +
    `allof (currentdate :zone "+0000" :is "date" "${p.date}", currentdate :zone "+0000" :value "ge" "time" "${p.time}"))`
  );
}

function nowBefore(p: { date: string; time: string }): string {
  return (
    `anyof (currentdate :zone "+0000" :value "lt" "date" "${p.date}", ` +
    `allof (currentdate :zone "+0000" :is "date" "${p.date}", currentdate :zone "+0000" :value "lt" "time" "${p.time}"))`
  );
}

/**
 * The vacation script. `extensions` are the Sieve extensions the server
 * offers. With "date" and "relational" the script answers only from fromDate
 * (inclusive) until toDate (exclusive), as RFC 8621 §8 describes; without
 * them it has no date test and the window is left to the client. The dates
 * are kept in the markers either way. A date that isn't one, or a fromDate
 * after the toDate, is refused with invalidProperties.
 */
export function generateScript(
  v: VacationProps,
  extensions: ReadonlySet<string> = new Set(),
  previous: string | null = null,
): string {
  const from = v.fromDate ? utcParts(v.fromDate, "fromDate") : null;
  const to = v.toDate ? utcParts(v.toDate, "toDate") : null;
  if (from && to && from.ms > to.ms) {
    throw new JmapError("invalidProperties", "fromDate is after toDate", { properties: ["fromDate", "toDate"] });
  }

  // Markers are stored on dedicated comment lines so re-reading the script
  // can recover what the user typed even when the autoresponder is disabled.
  // We only emit the actual `vacation` action when enabled; otherwise the
  // script contains markers + a no-op and doesn't answer. `previous` is the
  // script ours took the active slot from, put back when the responder is
  // switched off.
  const markers = [
    markerLine("subject", v.subject),
    markerLine("from", v.fromDate),
    markerLine("to", v.toDate),
    markerLine("text", v.textBody),
    markerLine("html", v.htmlBody),
  ];
  if (previous) markers.push(markerLine("previous", previous));

  if (!v.isEnabled) {
    return [
      'require ["vacation"];',
      "",
      "# bulwark-vacation: disabled",
      ...markers,
      "",
    ].join("\n");
  }

  // RFC 5230 vacation parameters: :days N, :subject "...", :addresses, etc.
  // We only set the fields the JMAP client gave us. (`:from` would be the
  // reply's sender address, so no date goes there.)
  const params: string[] = [":days 1"];
  if (v.subject) params.push(`:subject "${escape(v.subject.replace(/[\r\n]+/g, " "))}"`);
  // The answer is plain text, made from the HTML when that is all there is (RFC 8621 §8).
  const body = v.textBody || (v.htmlBody ? htmlToText(v.htmlBody) : "") || (v.textBody ?? "I am away.");
  const action = `vacation ${params.join(" ")} "${escape(body)}";`;

  const canTestDates = extensions.has("date") && extensions.has("relational");
  const dateTests = canTestDates
    ? [from ? nowAtOrAfter(from) : null, to ? nowBefore(to) : null].filter((t): t is string => t !== null)
    : [];
  if (dateTests.length === 0) {
    return ['require ["vacation"];', "", "# bulwark-vacation: enabled", ...markers, "", action, ""].join("\n");
  }
  const test = dateTests.length === 1 ? dateTests[0]! : `allof (${dateTests.join(", ")})`;
  return [
    'require ["vacation", "date", "relational"];',
    "",
    "# bulwark-vacation: enabled",
    ...markers,
    "",
    `if ${test} {`,
    `  ${action}`,
    "}",
    "",
  ].join("\n");
}

/** The Sieve extensions the server announced in its SIEVE capability, lowercased. */
function serverExtensions(client: SieveClient): Set<string> {
  // SieveClient keeps the greeting's capabilities in a private map, keyed by
  // the upper-cased capability name. When it can't be read, no extension is
  // assumed and the script has no date test.
  const caps = (client as unknown as { capabilities?: unknown }).capabilities;
  const list = caps instanceof Map ? caps.get("SIEVE") : undefined;
  return new Set(typeof list === "string" ? list.toLowerCase().split(/\s+/).filter(Boolean) : []);
}

function markerLine(key: string, value: string | null | undefined): string {
  if (value == null) return `# bulwark.${key}=`;
  // base64 keeps newlines, semicolons, and quotes from confusing the parser.
  const enc = Buffer.from(value, "utf8").toString("base64");
  return `# bulwark.${key}=${enc}`;
}

function readMarker(script: string, key: string): string | null {
  const re = new RegExp(`^#\\s*bulwark\\.${key}=(.*)$`, "m");
  const m = re.exec(script);
  if (!m || m[1] === undefined) return null;
  const enc = m[1].trim();
  if (!enc) return null;
  try {
    return Buffer.from(enc, "base64").toString("utf8");
  } catch {
    return null;
  }
}

function escape(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

const BLANK: VacationProps = { isEnabled: false, subject: null, textBody: null, htmlBody: null, fromDate: null, toDate: null };

/**
 * The stored response. `forWrite` is for a caller that writes the result
 * back: a script that is listed but cannot be read then fails the call
 * instead of reading as blank, unless the server says it is gone.
 */
export async function readVacation(client: SieveClient, forWrite = false): Promise<VacationProps> {
  const list = await listScripts(client);
  const ours = await findResponder(client, list);
  if (ours.name === null) return { ...BLANK };
  const active = list.some((s) => s.name === ours.name && s.active);
  const body = ours.body;
  if (body === null) {
    if (forWrite) throw ours.unreadable;
    // Some servers return NO if the script is empty. Treat as a blank
    // autoresponder so /get doesn't error out.
    return { ...BLANK, isEnabled: active };
  }
  return {
    // The script answers when it carries the action, and holds the slot or
    // something that runs includes it.
    isEnabled: carriesAction(body) && (active || (await runsIncluded(client, ours.name))),
    subject: readMarker(body, "subject"),
    textBody: readMarker(body, "text"),
    htmlBody: readMarker(body, "html"),
    fromDate: readMarker(body, "from"),
    toDate: readMarker(body, "to"),
  };
}

/**
 * Follows a rename of the script the responder gives its place back to: the
 * responder's script records it by name.
 */
export async function followRename(client: SieveClient, responder: string, from: string, to: string): Promise<void> {
  const body = await client.getScript(responder);
  if (!isResponderScript(body) || readMarker(body, "previous") !== from) return;
  await client.putScript(responder, body.replace(/^#\s*bulwark\.previous=.*$/m, () => markerLine("previous", to)));
}

/**
 * Writes the response. Where the server offers `include`, the responder's
 * script runs beside the active script and takes nobody's place (see
 * ./scripts.ts). Elsewhere a server runs one script at a time (RFC 5804), so
 * switching the responder on makes ours the active one, and the script that
 * was active before it (filters another client manages) is recorded in ours.
 * Switching it off gives that script its place back. When ours isn't the
 * active script, switching off leaves whatever is active alone.
 *
 * A `vacation` script this module did not write belongs to someone else and
 * is not overwritten: the responder's script then keeps its old name, and
 * the write is refused as forbidden only when that name is taken the same
 * way. A script that cannot be read is taken as ours, with nothing recorded
 * to give its place back to.
 */
export async function writeVacation(client: SieveClient, v: VacationProps): Promise<void> {
  const extensions = serverExtensions(client);
  generateScript(v, extensions); // refuse a bad date before anything is written
  const { list: scripts, responder } = await settleResponder(client, await listScripts(client));
  const name = responder.name ?? responder.target;
  if (name === null) {
    log.warn("vacation: scripts this proxy did not write hold both of the responder's names; left alone");
    throw new JmapError("forbidden", "Sieve scripts that the responder did not write hold its names");
  }
  if (await storeIncluded(client, name, generateScript(v, extensions), v.isEnabled)) return;
  const active = scripts.find((s) => s.active)?.name ?? null;
  const oursActive = active === name;
  const previous = oursActive ? (responder.body === null ? null : readMarker(responder.body, "previous")) : active;
  if (!v.isEnabled && oursActive) {
    const back = previous && scripts.some((s) => s.name === previous) ? previous : null;
    await activateScript(client, back);
    try {
      await client.putScript(name, generateScript(v, extensions, null));
    } catch {
      throw new JmapError("serverPartialFail", "Vacation stopped and filters were restored, but the vacation script could not be updated.");
    }
    return;
  }
  await client.putScript(name, generateScript(v, extensions, v.isEnabled ? previous : null));
  if (v.isEnabled && !oursActive) {
    try {
      await activateScript(client, name);
    } catch {
      throw new JmapError("serverPartialFail", "Vacation script was saved but could not be activated.");
    }
  }
}

/**
 * Switches the responder on with the response it holds, as
 * VacationResponse/set does. Answers whether it was off.
 */
export async function switchResponderOn(client: SieveClient): Promise<boolean> {
  const v = await readVacation(client, true);
  if (v.isEnabled) return false;
  await writeVacation(client, { ...v, isEnabled: true });
  return true;
}

/**
 * Has the responder, when it is on, run once after the active script
 * changed or got another body: from the master, unless the active script
 * includes the responder's script on its own.
 */
export async function followActiveScript(client: SieveClient): Promise<void> {
  if (!canInclude(client)) return;
  const responder = await findResponder(client, await listScripts(client));
  if (responder.name === null || responder.body === null) return;
  await keepIncluded(client, responder.name, carriesAction(responder.body));
}
