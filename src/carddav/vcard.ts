// vCard 3.0 / 4.0 parser → JSContact (RFC 9553) projection used by JMAP for
// Contacts (RFC 9610), and the reverse serialiser used by ContactCard/set.
// We don't aim for full fidelity - we cover the properties webmail actually
// displays: FN, N, EMAIL, TEL, ORG, TITLE, ADR, NOTE, URL, BDAY,
// ANNIVERSARY, DEATHDATE, NICKNAME, KIND, MEMBER, UID, REV, and those in
// EXTRAS below. Anything else is passed through untouched on update.

import { Buffer } from "node:buffer";

export interface JsContact {
  uid: string;
  kind?: "individual" | "group" | "org" | "location" | "device" | "application";
  name?: {
    full?: string;
    components?: Array<{
      kind:
        | "given"
        | "surname"
        | "prefix"
        | "suffix"
        | "additional"
        | "separator"
        | "credential"
        | "title"
        | "middle"
        | "given2"
        | "surname2"
        | "generation";
      value: string;
    }>;
  };
  nicknames?: Record<string, { name: string }>;
  emails?: Record<string, EntryDetails & { address: string }>;
  phones?: Record<string, EntryDetails & { number: string; features?: Record<string, boolean> }>;
  organizations?: Record<string, { name?: string; units?: Array<{ name: string }> }>;
  titles?: Record<string, { name: string; kind?: "title" | "role" }>;
  addresses?: Record<
    string,
    {
      components?: Array<{ kind: string; value: string }>;
      full?: string;
      contexts?: Record<string, boolean>;
      pref?: number;
      // Flat fields kept for the webmail UI's legacy reader.
      street?: string;
      locality?: string;
      region?: string;
      postcode?: string;
      country?: string;
    }
  >;
  notes?: Record<string, { note: string }>;
  links?: Record<string, { uri: string; kind?: "contact" | "generic" }>;
  anniversaries?: Record<string, { kind: "birth" | "death" | "wedding" | "other"; date: string | AnniversaryDate }>;
  /** Group membership (KIND:group): map of member UID/URI → true. */
  members?: Record<string, boolean>;
  keywords?: Record<string, boolean>;
  media?: Record<string, ContactResource>;
  calendars?: Record<string, ContactResource>;
  schedulingAddresses?: Record<string, ContactResource>;
  directories?: Record<string, ContactResource>;
  cryptoKeys?: Record<string, ContactResource>;
  onlineServices?: Record<string, EntryDetails & { uri?: string; service?: string; user?: string }>;
  preferredLanguages?: Record<string, EntryDetails & { language: string }>;
  personalInfo?: Record<string, { kind: string; value: string; level?: string }>;
  relatedTo?: Record<string, { relation?: Record<string, boolean> }>;
  speakToAs?: { grammaticalGender?: string; pronouns?: Record<string, EntryDetails & { pronouns: string }> };
  updated?: string;
  prodId?: string;
}

/** What an entry says besides its value. */
interface EntryDetails {
  contexts?: Record<string, boolean>;
  pref?: number;
  label?: string;
}

/** A photo, key, calendar or other resource named by a URI (data: for one inside the card). */
export interface ContactResource extends EntryDetails {
  kind?: string;
  uri: string;
  mediaType?: string;
}

/** RFC 9553 §1.5.5 date shapes a client may send for anniversaries. */
export type AnniversaryDate =
  | { "@type"?: "Timestamp"; utc: string }
  | { "@type"?: "PartialDate"; year?: number; month?: number; day?: number };

export interface ParsedLine {
  name: string;
  params: Record<string, string[]>;
  value: string;
  /** What the X-ABLabel line of its group says, see withLabels. */
  label?: string;
}

/**
 * Parse a vCard 3.0/4.0 text body. Returns one JsContact per `BEGIN:VCARD` /
 * `END:VCARD` block. Tolerant of folded lines (RFC 6350 §3.2), unknown
 * properties, and non-ASCII content.
 */
export function parseVCards(text: string): JsContact[] {
  // A photo is one line of up to some MB, so nothing here looks through a line without need.
  const lines = unfold(text).split("\n");
  const out: JsContact[] = [];
  let current: string[] | null = null;

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const upper = line.length <= "BEGIN:VCARD".length ? line.toUpperCase() : "";
    if (upper === "BEGIN:VCARD") {
      current = [];
      continue;
    }
    if (upper === "END:VCARD") {
      if (current) out.push(toJsContact(withLabels(current)));
      current = null;
      continue;
    }
    current?.push(line);
  }
  return out;
}

/** The label each group of a card has, in the form Apple gives it: "item1.TEL:…" and "item1.X-ABLabel:Office". */
function groupLabels(lines: string[]): Map<string, string> {
  const labels = new Map<string, string>();
  for (const line of lines) {
    if (!LABEL_LINE.test(line)) continue;
    const said = unescapeValue(line.slice(line.indexOf(":") + 1)).trim();
    // A label Apple has built in: _$!<Home>!$_
    const label = /^_\$!<(.*)>!\$_$/.exec(said)?.[1] ?? said;
    if (label) labels.set(groupOf(line).toLowerCase(), label);
  }
  return labels;
}

/** The parsed lines of a card, phone numbers and email addresses with the label of their group. */
function withLabels(lines: string[], labels = groupLabels(lines)): ParsedLine[] {
  return lines.flatMap((line) => {
    const p = parseLine(line, true);
    if (!p) return [];
    const label = p.name === "TEL" || p.name === "EMAIL" ? labels.get(groupOf(line).toLowerCase()) : undefined;
    return [label ? { ...p, label } : p];
  });
}

export function unfold(text: string): string {
  // RFC 6350 §3.2: a line wrapped at 75 octets is folded by inserting CRLF
  // followed by a single whitespace. To unfold, drop those join points.
  return text.replace(/\r?\n[ \t]/g, "");
}

// A line names a few parameters, and the longest (LABEL, ALTREP, a list of
// MEMBERs) take some kB. Photos and attachments are in the value, which has
// no limit here.
const MAX_PARAMS = 1000;
const MAX_PARAM_CHARS = 1024 * 1024;

// `keepCase` preserves parameter values: iCalendar's TZID=Europe/Berlin and vCard's LABEL are case-sensitive.
export function parseLine(line: string, keepCase = false): ParsedLine | null {
  // Property syntax:  GROUP.NAME;PARAM=val;PARAM=val:value
  // Values can contain ":" if escaped or inside quoted parameters; we look
  // for the first unquoted ":".
  let i = 0;
  let inQuote = false;
  let colonIdx = -1;
  for (; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') inQuote = !inQuote;
    else if (ch === ":" && !inQuote) {
      colonIdx = i;
      break;
    }
  }
  if (colonIdx < 0 || colonIdx > MAX_PARAM_CHARS) return null;

  const head = line.slice(0, colonIdx);
  const value = line.slice(colonIdx + 1);
  const segs = splitUnquoted(head, ";");
  if (segs.length === 0) return null;
  const namePart = segs[0];
  if (!namePart) return null;
  const dot = namePart.indexOf(".");
  const name = (dot >= 0 ? namePart.slice(dot + 1) : namePart).toUpperCase();

  const params: Record<string, string[]> = {};
  for (let s = 1; s < segs.length && s <= MAX_PARAMS; s++) {
    const seg = segs[s]!;
    const eq = seg.indexOf("=");
    if (eq < 0) {
      // vCard 2.1 bare type, e.g. "HOME"
      const upper = seg.toUpperCase();
      (params["TYPE"] ??= []).push(upper);
      continue;
    }
    const k = seg.slice(0, eq).toUpperCase();
    const v = seg.slice(eq + 1);
    let values = splitUnquoted(v, ",").map((x) => (keepCase ? stripQuotes(x) : stripQuotes(x).toUpperCase()));
    // RFC 6350 writes several types in one pair of quotes: TYPE="voice,home".
    if (k === "TYPE") values = values.flatMap((x) => x.split(","));
    const list = (params[k] ??= []);
    for (const x of values) list.push(x);
  }
  return { name, params, value };
}

function splitUnquoted(s: string, sep: string): string[] {
  const out: string[] = [];
  let buf = "";
  let inQuote = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '"') {
      inQuote = !inQuote;
      buf += ch;
    } else if (ch === sep && !inQuote) {
      out.push(buf);
      buf = "";
    } else {
      buf += ch;
    }
  }
  out.push(buf);
  return out;
}

/**
 * The fields of a structured value, or the items of a list, still escaped: a
 * separator after a backslash is text, and a double quote is any character.
 */
function splitValue(s: string, sep: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\\") i++;
    else if (s[i] === sep) {
      out.push(s.slice(start, i));
      start = i + 1;
    }
  }
  out.push(s.slice(start));
  return out;
}

function stripQuotes(s: string): string {
  return s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1) : s;
}

export function unescapeValue(v: string): string {
  if (!v.includes("\\")) return v;
  return v.replace(/\\([nN,;:\\])/g, (_m, c: string) => (c === "n" || c === "N" ? "\n" : c));
}

/** PREF=1 (vCard 4.0) or TYPE=pref (3.0). */
function prefOf(p: ParsedLine): { pref?: number } {
  const pref = parseFloat((p.params["PREF"] ?? [])[0] ?? "");
  if (Number.isFinite(pref)) return { pref };
  return (p.params["TYPE"] ?? []).some((x) => x.toLowerCase() === "pref") ? { pref: 1 } : {};
}

/** The text of a parameter: RFC 6868's escapes, and the \n RFC 6350 shows for LABEL. */
function unescapeParam(v: string): string {
  return v.replace(/\^([n'^])|\\n/gi, (_m, c: string | undefined) => (c === "^" ? "^" : c === "'" ? '"' : "\n"));
}

// TEL types and the JSContact features they stand for.
const PHONE_FEATURES: Record<string, string> = {
  cell: "mobile", mobile: "mobile", fax: "fax", voice: "voice", text: "text", sms: "text",
  pager: "pager", video: "video", textphone: "textphone", "main-number": "main-number",
};

// -- Properties kept line by line ---------------------------------------------
//
// An entry of these properties the client leaves as it was keeps the vCard line
// it came from, with every parameter and group on it; only a new or changed
// entry is written anew.

interface OutLine {
  name: string;
  params?: Record<string, string[] | undefined>;
  value: string;
}

interface Extra {
  names: string[];
  /** What the id of an entry starts with when the vCard doesn't name it. */
  id: string;
  /** The entries of one line, with a null key where the id is counted; none when the line can't be shown. */
  read(p: ParsedLine): Array<[string | null, unknown]>;
  /** The lines for these entries, null when one of them has no vCard form. */
  write(entries: Array<[string, unknown]>): OutLine[] | null;
}

const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

function param(p: ParsedLine, name: string): string | undefined {
  return p.params[name]?.[0] ? unescapeParam(p.params[name]![0]!) : undefined;
}

function detailsOf(p: ParsedLine): EntryDetails {
  const types = (p.params["TYPE"] ?? []).map((t) => t.toLowerCase());
  const contexts = { ...(types.includes("home") ? { private: true } : {}), ...(types.includes("work") ? { work: true } : {}) };
  const label = param(p, "X-ABLABEL");
  return { ...(Object.keys(contexts).length ? { contexts } : {}), ...prefOf(p), ...(label ? { label } : {}) };
}

function detailParams(e: EntryDetails): Record<string, string[] | undefined> {
  return { TYPE: contextTypes(e.contexts), PREF: prefParam(e.pref), "X-ABLABEL": e.label ? [e.label] : undefined };
}

/** A URI goes in as it is, anything else as escaped text. */
function uriOrText(v: string): string {
  return HAS_SCHEME.test(v) ? v.replace(/[\r\n]+/g, "") : escapeValue(v);
}

/** Writes each entry on its own; null when one can't be. */
function eachEntry<T>(write: (e: T, key: string) => OutLine | null): Extra["write"] {
  return (entries) => {
    const lines = entries.map(([key, e]) => (e && typeof e === "object" ? write(e as T, key) : null));
    return lines.every((l) => l !== null) ? lines : null;
  };
}

/**
 * Resources named by a URI. `kinds` gives the JSContact kind of each vCard
 * property, null when it has none. `strict` leaves out a value that is no URI.
 */
function resources(id: string, kinds: Record<string, string | null>, strict = false): Extra {
  return {
    names: Object.keys(kinds),
    id,
    read(p) {
      const file = inlineFile(p);
      const uri = file?.uri ?? unescapeValue(p.value).trim();
      if (!uri || (strict && !HAS_SCHEME.test(uri))) return [];
      const mediaType = file?.mediaType ?? param(p, "MEDIATYPE") ?? /^data:([^;,]+)/i.exec(uri)?.[1];
      const kind = kinds[p.name];
      return [[null, { ...(kind ? { kind } : {}), uri, ...(mediaType ? { mediaType } : {}), ...detailsOf(p) }]];
    },
    write: eachEntry<ContactResource>((e) => {
      const name = Object.keys(kinds).find((n) => kinds[n] === null || kinds[n] === e.kind);
      if (!name || typeof e.uri !== "string" || !e.uri || (strict && !HAS_SCHEME.test(e.uri))) return null;
      const inline = /^data:/i.test(e.uri);
      // A data: URI without a media type takes the entry's.
      const uri = e.mediaType && /^[\w.+-]+\/[\w.+-]+$/.test(e.mediaType) ? e.uri.replace(/^data:;?(?=base64,)/i, `data:${e.mediaType};`) : e.uri;
      const params = { VALUE: name === "KEY" && !HAS_SCHEME.test(uri) ? ["text"] : undefined, ...detailParams(e) };
      return { name, params: { ...params, MEDIATYPE: e.mediaType && !inline ? [e.mediaType] : undefined }, value: uriOrText(uri) };
    }),
  };
}

// RFC 6715: how EXPERTISE names the levels HOBBY and INTEREST share with JSContact.
const EXPERTISE_LEVELS: Record<string, string> = { high: "expert", medium: "average", low: "beginner" };
const PERSONAL_KINDS = ["hobby", "interest", "expertise"];

const EXTRAS: Record<string, Extra> = {
  keywords: {
    names: ["CATEGORIES"],
    id: "",
    read: (p) => splitValue(p.value, ",").map((k) => unescapeValue(k).trim()).filter(Boolean).map((k) => [k, true]),
    write(entries) {
      const names = entries.map(([k]) => k.trim()).filter(Boolean);
      return names.length ? [{ name: "CATEGORIES", value: names.map(escapeValue).join(",") }] : [];
    },
  },
  media: resources("m", { PHOTO: "photo", LOGO: "logo", SOUND: "sound" }, true),
  // A key may be written out as text (RFC 6350 §6.8.1).
  cryptoKeys: resources("k", { KEY: null }),
  calendars: resources("c", { CALURI: "calendar", FBURL: "freeBusy" }),
  schedulingAddresses: resources("s", { CALADRURI: null }),
  directories: resources("d", { SOURCE: "entry", "ORG-DIRECTORY": "directory" }),
  onlineServices: {
    names: ["IMPP", "SOCIALPROFILE", "X-SOCIALPROFILE"],
    id: "os",
    read(p) {
      const uri = unescapeValue(p.value).trim();
      if (!uri) return [];
      const type = p.name === "X-SOCIALPROFILE" ? (p.params["TYPE"] ?? []).find((t) => !/^(?:home|work|pref)$/i.test(t)) : undefined;
      const service = param(p, "SERVICE-TYPE") ?? param(p, "X-SERVICE-TYPE") ?? type;
      const user = param(p, "USERNAME") ?? param(p, "X-USER");
      return [[null, { uri, ...(service ? { service } : {}), ...(user ? { user } : {}), ...detailsOf(p) }]];
    },
    write: eachEntry<NonNullable<JsContact["onlineServices"]>[string]>((e) => {
      const value = e.uri || e.user;
      if (typeof value !== "string") return null;
      const web = /^https?:/i.test(value);
      const params = { ...detailParams(e), [web ? "SERVICE-TYPE" : "X-SERVICE-TYPE"]: e.service ? [e.service] : undefined, USERNAME: e.user ? [e.user] : undefined };
      return { name: web ? "SOCIALPROFILE" : "IMPP", params, value: uriOrText(value) };
    }),
  },
  preferredLanguages: {
    names: ["LANG"],
    id: "l",
    read: (p) => (p.value.trim() ? [[null, { language: unescapeValue(p.value).trim(), ...detailsOf(p) }]] : []),
    write: eachEntry<EntryDetails & { language?: string }>((e) =>
      e.language ? { name: "LANG", params: detailParams(e), value: escapeValue(e.language) } : null,
    ),
  },
  personalInfo: {
    names: PERSONAL_KINDS.map((k) => k.toUpperCase()),
    id: "i",
    read(p) {
      const said = param(p, "LEVEL")?.toLowerCase();
      const level = Object.keys(EXPERTISE_LEVELS).find((l) => l === said || EXPERTISE_LEVELS[l] === said);
      const value = unescapeValue(p.value).trim();
      return value ? [[null, { kind: p.name.toLowerCase(), value, ...(level ? { level } : {}) }]] : [];
    },
    write: eachEntry<{ kind?: string; value?: string; level?: string }>((e) => {
      if (!e.kind || !PERSONAL_KINDS.includes(e.kind) || !e.value) return null;
      const level = e.level && Object.hasOwn(EXPERTISE_LEVELS, e.level) ? (e.kind === "expertise" ? EXPERTISE_LEVELS[e.level]! : e.level) : undefined;
      return { name: e.kind.toUpperCase(), params: { LEVEL: level ? [level] : undefined }, value: escapeValue(e.value) };
    }),
  },
  relatedTo: {
    names: ["RELATED"],
    id: "",
    read(p) {
      const who = unescapeValue(p.value).trim();
      const types = (p.params["TYPE"] ?? []).map((t) => t.toLowerCase());
      return who ? [[who, types.length ? { relation: Object.fromEntries(types.map((t) => [t, true])) } : {}]] : [];
    },
    write: eachEntry<{ relation?: Record<string, boolean> }>((e, who) => {
      const types = Object.entries(e.relation ?? {}).filter(([, on]) => on).map(([t]) => t);
      return { name: "RELATED", params: { VALUE: HAS_SCHEME.test(who) ? undefined : ["text"], TYPE: types }, value: uriOrText(who) };
    }),
  },
  // Its entries are "grammaticalGender" and "pronouns/<id>".
  speakToAs: {
    names: ["GRAMGENDER", "PRONOUNS"],
    id: "pronouns/p",
    read(p) {
      const value = unescapeValue(p.value).trim();
      if (!value) return [];
      return p.name === "GRAMGENDER" ? [["grammaticalGender", value.toLowerCase()]] : [[null, { pronouns: value, ...detailsOf(p) }]];
    },
    write(entries) {
      const lines = entries.map(([key, e]): OutLine | null => {
        if (key === "grammaticalGender") return typeof e === "string" ? { name: "GRAMGENDER", value: escapeValue(e) } : null;
        const { pronouns, ...rest } = e as EntryDetails & { pronouns?: string };
        return pronouns ? { name: "PRONOUNS", params: detailParams(rest), value: escapeValue(pronouns) } : null;
      });
      return lines.every((l) => l !== null) ? lines : null;
    },
  },
};
const EXTRA_BY_NAME = new Map(Object.entries(EXTRAS).flatMap(([prop, x]) => x.names.map((n) => [n, prop] as const)));

interface ExtraLine {
  prop: string;
  entries: Array<[string, unknown]>;
}

/** Reads the lines of one card in order, so that an entry gets the same id each time. */
function extraReader(): (p: ParsedLine) => ExtraLine | null {
  const count: Record<string, number> = {};
  return (p) => {
    const prop = EXTRA_BY_NAME.get(p.name);
    if (!prop) return null;
    const { id, read } = EXTRAS[prop]!;
    const entries = read(p).map(([key, v]): [string, unknown] => [key ?? `${id}${(count[prop] = (count[prop] ?? 0) + 1)}`, v]);
    return { prop, entries };
  };
}

function addEntry(c: Record<string, unknown>, prop: string, key: string, value: unknown): void {
  let target = (c[prop] ??= {}) as Record<string, unknown>;
  if (key.startsWith("pronouns/") && prop === "speakToAs") {
    target = (target["pronouns"] ??= {}) as Record<string, unknown>;
    key = key.slice("pronouns/".length);
  }
  // Two lines may relate to the same person in different ways.
  if (prop === "relatedTo" && Object.hasOwn(target, key)) {
    const known = target[key] as { relation?: object };
    const { relation } = value as { relation?: object };
    if (relation) known.relation = Object.assign(known.relation ?? {}, relation);
  } else {
    target[key] = value;
  }
}

/** The entries of a property of EXTRAS, null when the value isn't one. */
function entriesOf(prop: string, value: unknown): Array<[string, unknown]> | null {
  if (value == null) return [];
  if (typeof value !== "object" || Array.isArray(value)) return null;
  let entries = Object.entries(value);
  if (prop === "speakToAs") {
    const { grammaticalGender, pronouns } = value as NonNullable<JsContact["speakToAs"]>;
    entries = [["grammaticalGender", grammaticalGender], ...Object.entries(pronouns ?? {}).map(([k, v]): [string, unknown] => [`pronouns/${k}`, v])];
  }
  return entries.filter(([, v]) => !isBlank(v));
}

/** JSON with the keys in order: the same for any two values that are deeply equal. */
export function sortedJson(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) =>
    x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x,
  );
}

/** An entry that says nothing, such as one read from an empty "LANG:" line. It is left out like an empty phone number. */
function isBlank(v: unknown): boolean {
  if (v == null || v === false || v === "") return true;
  if (typeof v !== "object") return false;
  const e = v as Record<string, unknown>;
  return !e["user"] && ["uri", "language", "value", "pronouns"].some((k) => e[k] === "");
}

const STORED_PROPS = new Set([
  "uid", "kind", "name", "nicknames", "emails", "phones", "organizations", "titles", "addresses", "notes", "links", "anniversaries", "members",
  // About the card itself: written anew each time, or without a use here.
  "updated", "prodId", "created", "version",
]);
// Managed map properties whose entries serializeVCard doesn't write a custom label for.
const UNLABELLED_MAPS = new Set(["nicknames", "organizations", "titles", "addresses", "notes", "links", "anniversaries"]);

/** The properties of a card that serializeVCard has no way to write. */
export function unstoredProps(card: Record<string, unknown>): string[] {
  return Object.entries(card)
    .filter(([prop, value]) => {
      if (value == null) return false;
      if (UNLABELLED_MAPS.has(prop)) {
        return typeof value === "object" && Object.values(value).some((e) => e && typeof e === "object" && (e as { label?: unknown }).label != null && (e as { label?: unknown }).label !== "");
      }
      if (STORED_PROPS.has(prop)) return false;
      if (!Object.hasOwn(EXTRAS, prop)) return typeof value !== "object" || Object.keys(value).length > 0;
      const entries = entriesOf(prop, value);
      return !entries || EXTRAS[prop]!.write(entries) === null;
    })
    .map(([prop]) => prop);
}

/** Apple Contacts marks company cards with X-ABShowAs:COMPANY instead of KIND:org. */
function isAppleCompany(p: ParsedLine): boolean {
  return p.name === "X-ABSHOWAS" && unescapeValue(p.value).trim().toUpperCase() === "COMPANY";
}

function toJsContact(props: ParsedLine[]): JsContact {
  const c: JsContact = { uid: "" };
  const emailIdxByCount: { i: number } = { i: 0 };
  const phoneIdxByCount: { i: number } = { i: 0 };
  const orgIdxByCount: { i: number } = { i: 0 };
  const titleIdxByCount: { i: number } = { i: 0 };
  const adrIdxByCount: { i: number } = { i: 0 };
  const noteIdxByCount: { i: number } = { i: 0 };
  const linkIdxByCount: { i: number } = { i: 0 };
  const nickIdxByCount: { i: number } = { i: 0 };
  const weddingIdxByCount: { i: number } = { i: 0 };
  const readExtra = extraReader();

  for (const p of props) {
    switch (p.name) {
      case "VERSION":
        break;
      case "UID":
        c.uid = unescapeValue(p.value);
        break;
      case "FN": {
        const v = unescapeValue(p.value);
        c.name = c.name ?? {};
        c.name.full = v;
        break;
      }
      case "N": {
        // surname;given;additional;prefix;suffix
        const parts = splitValue(p.value, ";").map(unescapeValue);
        const components: Array<{ kind: "given" | "surname" | "additional" | "prefix" | "suffix"; value: string }> = [];
        const map: Array<{ kind: "given" | "surname" | "additional" | "prefix" | "suffix"; idx: number }> = [
          { kind: "surname", idx: 0 },
          { kind: "given", idx: 1 },
          { kind: "additional", idx: 2 },
          { kind: "prefix", idx: 3 },
          { kind: "suffix", idx: 4 },
        ];
        for (const m of map) {
          const v = parts[m.idx];
          if (v) components.push({ kind: m.kind, value: v });
        }
        if (components.length > 0) {
          c.name = c.name ?? {};
          c.name.components = components;
        }
        break;
      }
      case "NICKNAME": {
        const id = `n${++nickIdxByCount.i}`;
        c.nicknames = c.nicknames ?? {};
        c.nicknames[id] = { name: unescapeValue(p.value) };
        break;
      }
      case "EMAIL": {
        const id = `e${++emailIdxByCount.i}`;
        const types = (p.params["TYPE"] ?? []).map((x) => x.toLowerCase());
        const ctx: Record<string, boolean> = {};
        if (types.includes("home")) ctx["private"] = true;
        if (types.includes("work")) ctx["work"] = true;
        c.emails = c.emails ?? {};
        c.emails[id] = {
          address: unescapeValue(p.value),
          ...(Object.keys(ctx).length ? { contexts: ctx } : {}),
          ...prefOf(p),
          ...(p.label ? { label: p.label } : {}),
        };
        break;
      }
      case "TEL": {
        const id = `p${++phoneIdxByCount.i}`;
        const types = (p.params["TYPE"] ?? []).map((x) => x.toLowerCase());
        const ctx: Record<string, boolean> = {};
        if (types.includes("home")) ctx["private"] = true;
        if (types.includes("work")) ctx["work"] = true;
        const features: Record<string, boolean> = {};
        for (const t of types) if (Object.hasOwn(PHONE_FEATURES, t)) features[PHONE_FEATURES[t]!] = true;
        c.phones = c.phones ?? {};
        c.phones[id] = {
          number: unescapeValue(p.value),
          ...(Object.keys(ctx).length ? { contexts: ctx } : {}),
          ...(Object.keys(features).length ? { features } : {}),
          ...prefOf(p),
          ...(p.label ? { label: p.label } : {}),
        };
        break;
      }
      case "ORG": {
        const id = `o${++orgIdxByCount.i}`;
        const [name = "", ...rest] = splitValue(p.value, ";").map(unescapeValue);
        const units = rest.filter(Boolean);
        if (!name && units.length === 0) break;
        c.organizations = c.organizations ?? {};
        c.organizations[id] = {
          ...(name ? { name } : {}),
          ...(units.length ? { units: units.map((u) => ({ name: u })) } : {}),
        };
        break;
      }
      case "TITLE": {
        const id = `t${++titleIdxByCount.i}`;
        c.titles = c.titles ?? {};
        c.titles[id] = { name: unescapeValue(p.value), kind: "title" };
        break;
      }
      case "ROLE": {
        const id = `t${++titleIdxByCount.i}`;
        c.titles = c.titles ?? {};
        c.titles[id] = { name: unescapeValue(p.value), kind: "role" };
        break;
      }
      case "ADR": {
        // pobox;ext;street;locality;region;postcode;country
        const parts = splitValue(p.value, ";").map(unescapeValue);
        const id = `a${++adrIdxByCount.i}`;
        const types = (p.params["TYPE"] ?? []).map((x) => x.toLowerCase());
        const ctx: Record<string, boolean> = {};
        if (types.includes("home")) ctx["private"] = true;
        if (types.includes("work")) ctx["work"] = true;
        const components: Array<{ kind: string; value: string }> = [];
        const pobox = parts[0] ?? "";
        const ext = parts[1] ?? "";
        const street = parts[2] ?? "";
        const locality = parts[3] ?? "";
        const region = parts[4] ?? "";
        const postcode = parts[5] ?? "";
        const country = parts[6] ?? "";
        const full = unescapeParam((p.params["LABEL"] ?? []).join(","));
        if (pobox) components.push({ kind: "postOfficeBox", value: pobox });
        if (street) components.push({ kind: "name", value: street });
        if (ext) components.push({ kind: "apartment", value: ext });
        if (locality) components.push({ kind: "locality", value: locality });
        if (region) components.push({ kind: "region", value: region });
        if (postcode) components.push({ kind: "postcode", value: postcode });
        if (country) components.push({ kind: "country", value: country });
        c.addresses = c.addresses ?? {};
        c.addresses[id] = {
          ...(components.length ? { components } : {}),
          ...(full ? { full } : {}),
          ...(Object.keys(ctx).length ? { contexts: ctx } : {}),
          ...prefOf(p),
          ...(street ? { street } : {}),
          ...(locality ? { locality } : {}),
          ...(region ? { region } : {}),
          ...(postcode ? { postcode } : {}),
          ...(country ? { country } : {}),
        };
        break;
      }
      case "NOTE": {
        const id = `n${++noteIdxByCount.i}`;
        c.notes = c.notes ?? {};
        c.notes[id] = { note: unescapeValue(p.value) };
        break;
      }
      case "URL": {
        const id = `l${++linkIdxByCount.i}`;
        c.links = c.links ?? {};
        c.links[id] = { uri: unescapeValue(p.value), kind: "generic" };
        break;
      }
      case "BDAY": {
        const date = readDate(p);
        if (date) (c.anniversaries ??= {})["b1"] = { kind: "birth", date };
        break;
      }
      case "ANNIVERSARY": {
        const id = `w${++weddingIdxByCount.i}`;
        const other = p.params["X-KIND"]?.[0]?.toLowerCase() === "other";
        const date = readDate(p);
        if (date) (c.anniversaries ??= {})[id] = { kind: other ? "other" : "wedding", date };
        break;
      }
      case "DEATHDATE": {
        const date = readDate(p);
        if (date) (c.anniversaries ??= {})["d1"] = { kind: "death", date };
        break;
      }
      case "REV": {
        const updated = readTime(p.value);
        if (updated) c.updated = updated;
        break;
      }
      case "PRODID":
        c.prodId = unescapeValue(p.value);
        break;
      case "KIND":
      case "X-ADDRESSBOOKSERVER-KIND": {
        const k = unescapeValue(p.value).toLowerCase();
        if (k === "individual" || k === "group" || k === "org" || k === "location" || k === "device" || k === "application") {
          c.kind = k;
        }
        break;
      }
      case "MEMBER":
      case "X-ADDRESSBOOKSERVER-MEMBER": {
        const uri = unescapeValue(p.value);
        if (!uri) break;
        c.members = c.members ?? {};
        c.members[uri] = true;
        break;
      }
      default: {
        const line = readExtra(p);
        for (const [key, value] of line?.entries ?? []) addEntry(c as unknown as Record<string, unknown>, line!.prop, key, value);
      }
    }
  }
  if (!c.uid) {
    // Some servers don't include UID. Synthesize a stable one from FN/EMAIL.
    const seed = (c.name?.full ?? "") + "|" + (c.emails ? Object.values(c.emails)[0]?.address ?? "" : "");
    c.uid = `urn:vcard:${hashString(seed)}`;
  }
  c.kind = c.kind ?? (props.some(isAppleCompany) ? "org" : "individual");
  return c;
}

// ---------------------------------------------------------------------------
// JSContact → vCard serialisation (the write path for ContactCard/set): 4.0,
// or 3.0 for a card that is stored as 3.0.
// ---------------------------------------------------------------------------

/**
 * vCard property names the JSContact projection above models. Everything
 * else in an existing card (X-*, GEO, …) is opaque to us and is carried over
 * verbatim on update so we never destroy data we don't understand. The lines
 * of EXTRAS are carried over too, as long as the client leaves their entries
 * as they are.
 */
const MANAGED_PROPS = new Set([
  "BEGIN",
  "END",
  "VERSION",
  "PRODID",
  "REV",
  "UID",
  "FN",
  "N",
  "NICKNAME",
  "EMAIL",
  "TEL",
  "ORG",
  "TITLE",
  "ROLE",
  "ADR",
  "NOTE",
  "URL",
  "BDAY",
  "ANNIVERSARY",
  "DEATHDATE",
  "KIND",
  "X-ADDRESSBOOKSERVER-KIND",
  "MEMBER",
  "X-ADDRESSBOOKSERVER-MEMBER",
]);

export const PRODID = "-//Bulwark//legacy-proxy//EN";

export interface SerializeOpts {
  /**
   * The vCard text the card was loaded from. Properties we don't model are
   * copied through unchanged so a round trip through JMAP is lossless for
   * them.
   */
  preserveFrom?: string;
  /** Override REV (defaults to now). Tests pass a fixed value. */
  rev?: string;
  /** Target vCard version when there is no stored card to preserve from. */
  version?: "3.0" | "4.0";
}

interface Line {
  /** What the line is about: "phones/p1" for an entry, else the name of the property. */
  key: string;
  text: string;
  /** Goes on a line of its own, in the same group. */
  label?: string;
}

function lineText(l: OutLine, v3: boolean): string {
  const { name, params, value } = v3 ? toVersion3(l) : l;
  let head = name;
  for (const [k, vs] of Object.entries(params ?? {})) {
    if (!vs || vs.length === 0) continue;
    head += `;${k}=${vs.map(quoteParam).join(",")}`;
  }
  return `${head}:${value}`;
}

/** The lines of MANAGED_PROPS for a card, without those about the vCard itself. */
function managedLines(c: JsContact, v3: boolean): Line[] {
  const lines: Line[] = [];
  const push = (name: string, params: Record<string, string[] | undefined>, value: string, key = name, label?: unknown) => {
    lines.push({ key, text: lineText({ name, params, value }, v3), label: typeof label === "string" && label.trim() ? label.trim() : undefined });
  };

  push("UID", {}, escapeValue(c.uid));
  if (c.kind && c.kind !== "individual") push("KIND", {}, escapeValue(c.kind));

  const fn = fullName(c);
  push("FN", {}, escapeValue(fn));

  const comps = c.name?.components ?? [];
  if (comps.length > 0) {
    const pick = (...kinds: string[]) =>
      comps
        .filter((x) => kinds.includes(x.kind))
        .map((x) => x.value)
        .join(",");
    const n = [
      pick("surname", "surname2"),
      pick("given"),
      pick("additional", "middle", "given2"),
      pick("prefix", "title"),
      pick("suffix", "credential", "generation"),
    ];
    push("N", {}, n.map(escapeComponent).join(";"));
  } else if (v3) {
    // RFC 2426 §3.1.2 wants an N on every card.
    push("N", {}, ";;;;");
  }

  for (const [id, nick] of Object.entries(c.nicknames ?? {})) {
    if (nick?.name) push("NICKNAME", {}, escapeValue(nick.name), `nicknames/${id}`);
  }

  for (const [id, e] of Object.entries(c.emails ?? {})) {
    if (!e?.address) continue;
    push("EMAIL", { TYPE: contextTypes(e.contexts), PREF: prefParam(e.pref) }, escapeValue(e.address), `emails/${id}`, e.label);
  }

  for (const [id, p] of Object.entries(c.phones ?? {})) {
    if (!p?.number) continue;
    const types = contextTypes(p.contexts);
    const f = p.features ?? {};
    if (f["mobile"] || f["cell"]) types.push("cell");
    if (f["fax"]) types.push("fax");
    if (f["voice"]) types.push("voice");
    if (f["text"]) types.push("text");
    for (const same of ["pager", "video", "textphone", "main-number"]) if (f[same]) types.push(same);
    push("TEL", { TYPE: types, PREF: prefParam(p.pref) }, escapeValue(p.number), `phones/${id}`, p.label);
  }

  for (const [id, o] of Object.entries(c.organizations ?? {})) {
    if (!o) continue;
    const parts = [o.name ?? "", ...(o.units ?? []).map((u) => u.name)];
    if (parts.every((x) => !x)) continue;
    push("ORG", {}, parts.map(escapeComponent).join(";"), `organizations/${id}`);
  }

  for (const [id, t] of Object.entries(c.titles ?? {})) {
    if (!t?.name) continue;
    push(t.kind === "role" ? "ROLE" : "TITLE", {}, escapeValue(t.name), `titles/${id}`);
  }

  for (const [id, a] of Object.entries(c.addresses ?? {})) {
    if (!a) continue;
    const fields = addressFields(a);
    if (fields.every((x) => !x)) continue;
    const params: Record<string, string[] | undefined> = { TYPE: contextTypes(a.contexts), PREF: prefParam(a.pref) };
    if (a.full) params["LABEL"] = [a.full];
    push("ADR", params, fields.map(escapeComponent).join(";"), `addresses/${id}`);
  }

  for (const [id, n] of Object.entries(c.notes ?? {})) {
    if (n?.note) push("NOTE", {}, escapeValue(n.note), `notes/${id}`);
  }

  for (const [id, l] of Object.entries(c.links ?? {})) {
    if (l?.uri) push("URL", {}, escapeValue(l.uri), `links/${id}`);
  }

  for (const [id, an] of Object.entries(c.anniversaries ?? {})) {
    if (!an) continue;
    // A date in the text of an older client says the same as one of its parts.
    const read = typeof an.date === "string" ? dateOf(an.date.trim()) : an.date;
    const date = formatDate(read ?? an.date);
    if (!date) continue;
    const prop = an.kind === "birth" ? "BDAY" : an.kind === "death" ? "DEATHDATE" : "ANNIVERSARY";
    // Without VALUE=text a server can drop what is no date (Cyrus does).
    push(prop, { "X-KIND": an.kind === "other" ? ["other"] : undefined, VALUE: read ? undefined : ["text"] }, escapeValue(date), `anniversaries/${id}`);
  }

  for (const [uri, on] of Object.entries(c.members ?? {})) {
    if (on && uri) push("MEMBER", {}, escapeValue(uri), `members/${uri}`);
  }

  return lines;
}

interface StoredLine extends Line {
  raw: string;
}

/** The values of each key with the first of them last, to be taken off with pop(). */
function lastFirst<T>(pairs: Array<[string, T]>): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const [key, value] of pairs.reverse()) {
    const same = out.get(key);
    if (same) same.push(value);
    else out.set(key, [value]);
  }
  return out;
}

// The keys of the entries toJsContact numbers line by line.
const NUMBERED: Record<string, string> = {
  NICKNAME: "nicknames/n", EMAIL: "emails/e", TEL: "phones/p", ORG: "organizations/o", TITLE: "titles/t", ROLE: "titles/t",
  ADR: "addresses/a", NOTE: "notes/n", URL: "links/l", ANNIVERSARY: "anniversaries/w",
};
const NAMED: Record<string, string> = { BDAY: "anniversaries/b1", DEATHDATE: "anniversaries/d1", "X-ADDRESSBOOKSERVER-KIND": "KIND" };

/** The lines of a stored card for MANAGED_PROPS, each with the key of its entry and what managedLines writes for it. */
function storedLines(text: string, v3: boolean): StoredLine[] {
  const raws = unmanagedLines(text, true);
  const parsed = withLabels(raws, groupLabels(unmanagedLines(text)));
  const old = raws.map((raw, i) => ({ raw, p: parsed[i]! }));
  const texts = new Map(managedLines(toJsContact(parsed), v3).map((l) => [l.key, l.text]));
  const count = new Map<string, number>();
  return old.map(({ raw, p }) => {
    let key = NAMED[p.name] ?? p.name;
    const numbered = NUMBERED[p.name];
    if (numbered) {
      const n = (count.get(numbered) ?? 0) + 1;
      count.set(numbered, n);
      key = `${numbered}${n}`;
    } else if (p.name.endsWith("MEMBER")) key = `members/${unescapeValue(p.value)}`;
    return { raw, key, text: texts.get(key) ?? "", label: p.label };
  });
}

/** The group a line is in, with its dot ("item1."), or "". */
function groupOf(line: string): string {
  return /^[^.;:]+\./.exec(line)?.[0] ?? "";
}

// What Apple says about the other line of a group.
const GROUP_LABEL = /^[^.;:]+\.X-AB(?:LABEL|ADR)[;:]/i;
const LABEL_LINE = /^[^.;:]+\.X-ABLABEL[;:]/i;

/**
 * Serialise one JSContact as a vCard body (CRLF line endings). A card loaded
 * from a vCard 3.0 stays one, any other is written as 4.0. The line of an
 * entry that still says the same is written as stored; that of a changed entry
 * stays in its group, and the label of a removed one goes with it. A label the
 * client changed is written anew, in a group of its own if need be. An entry is
 * known by its id. One with an id the card didn't have takes the line of a
 * removed entry that says the same: a client may use ids of its own.
 */
export function serializeVCard(c: JsContact, opts: SerializeOpts = {}): string {
  const version = /^VERSION:[ \t]*([\d.]+)/im.exec(opts.preserveFrom ?? "")?.[1] ?? opts.version;
  const v3 = version === "3.0";
  const sameVersion = v3 || version === "4.0";
  const lines: string[] = ["BEGIN:VCARD", `VERSION:${v3 ? "3.0" : "4.0"}`, `PRODID:${escapeValue(PRODID)}`];

  const stored = opts.preserveFrom ? storedLines(opts.preserveFrom, v3) : [];
  const labelled = new Set(stored.map((s) => groupOf(s.raw).toLowerCase()));
  const byKey = new Map(stored.map((s) => [s.key, s]));
  // FN shows the last variant; N shows the last one with any of the 5 standard name components.
  const shown = stored.filter((s) => s.key === "N" && splitValue(parseLine(s.raw, true)!.value, ";").slice(0, 5).some(Boolean)).at(-1);
  if (shown) byKey.set("N", shown);
  const managed = managedLines(c, v3);
  const present = new Set(managed.map((l) => l.key));
  const said = (l: Line) => `${l.text}\n${l.label ?? ""}`;
  const removed = lastFirst([...byKey.values()].filter((s) => !present.has(s.key)).map((s) => [said(s), s]));
  const taken = new Set([...labelled, ...unmanagedLines(opts.preserveFrom ?? "").map((l) => groupOf(l).toLowerCase())]);
  let groupNumber = 0;
  const newGroup = () => {
    do groupNumber++;
    while (taken.has(`item${groupNumber}.`));
    return `item${groupNumber}.`;
  };
  // The groups whose stored label no longer holds.
  const relabelled = new Set<string>();
  if (sameVersion && !present.has("N")) {
    for (const alt of stored) if (alt.key === "N" && alt !== shown) lines.push(alt.raw);
  }
  for (const line of managed) {
    const { key, text, label } = line;
    const own = byKey.get(key) ?? removed.get(said(line))?.pop();
    if (own && sameVersion && (key === "FN" || key === "N")) {
      const old = parseLine(own.raw, true)!;
      const rewritten = own.text === text ? own.raw : own.raw.slice(0, own.raw.length - old.value.length) + text.slice(text.indexOf(":") + 1);
      for (const s of stored) if (s.key === key) lines.push(s === own ? rewritten : s.raw);
      continue;
    }
    const ownGroup = own ? groupOf(own.raw) : "";
    const changed = own?.label !== label;
    if (changed && ownGroup) relabelled.add(ownGroup.toLowerCase());
    const group = ownGroup || (changed && label ? newGroup() : "");
    lines.push(own && sameVersion && own.text === text ? (ownGroup ? "" : group) + own.raw : group + text);
    if (changed && label) lines.push(`${group}X-ABLabel:${escapeValue(label)}`);
  }

  lines.push(`REV:${opts.rev ?? new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z")}`);

  const card = c as unknown as Record<string, unknown>;
  // The groups of the entries whose stored line isn't written again.
  const groups = new Map<string, string>();
  const left = new Map(Object.keys(EXTRAS).map((prop) => [prop, new Set(entriesOf(prop, card[prop]) ?? [])]));
  if (opts.preserveFrom) {
    const readExtra = extraReader();
    const old = unmanagedLines(opts.preserveFrom).map((raw) => ({ raw, line: readExtra(parseLine(raw, true)!) }));
    // The categories are one list, whatever lines it is on.
    const oldKeywords = new Set(old.filter((o) => o.line?.prop === "keywords").flatMap((o) => o.line!.entries.map(([k]) => k)));
    const keywords = left.get("keywords")!;
    const sameKeywords = keywords.size === oldKeywords.size && [...keywords].every(([k]) => oldKeywords.has(k));
    // What a line and an entry have in common when they say the same. Only
    // keywords and relatedTo have keys that mean something.
    const saying = (prop: string, [key, value]: [string, unknown]) => `${prop} ${EXTRAS[prop]!.id === "" ? key : ""} ${sortedJson(value)}`;
    const idOf = (prop: string, key: string) => `${prop}/${key}`;
    const storedIds = new Set(old.flatMap((o) => (o.line?.entries ?? []).map(([key]) => idOf(o.line!.prop, key))));
    const all = [...left].flatMap(([prop, entries]) => [...entries].map((e) => ({ id: idOf(prop, e[0]), e, says: saying(prop, e) })));
    const byId = new Map(all.map((a) => [a.id, a]));
    const added = lastFirst(all.filter((a) => !storedIds.has(a.id)).map((a) => [a.says, a.e]));
    for (const { raw, line } of old) {
      if (!line && c.kind !== "org" && isAppleCompany(parseLine(raw, true)!)) continue;
      if (line?.entries.length) {
        labelled.add(groupOf(raw).toLowerCase());
        if (line.prop === "keywords" && !sameKeywords) continue;
        const entries = left.get(line.prop)!;
        const kept = line.entries.map((o) => {
          const own = byId.get(idOf(line.prop, o[0]));
          if (!own) return added.get(saying(line.prop, o))?.pop();
          return entries.has(own.e) && own.says === saying(line.prop, o) ? own.e : undefined;
        });
        if (kept.some((e) => !e)) {
          if (line.prop !== "keywords" && line.entries.length === 1) {
            const item = byId.get(idOf(line.prop, line.entries[0]![0]));
            if (item && entries.delete(item.e)) {
              for (const l of EXTRAS[line.prop]!.write([item.e]) ?? []) lines.push(groupOf(raw) + lineText(l, v3));
            }
            continue;
          }
          for (const [key] of line.entries) groups.set(idOf(line.prop, key), groupOf(raw));
          continue;
        }
        for (const e of kept) entries.delete(e!);
      }
      if (LABEL_LINE.test(raw) && relabelled.has(groupOf(raw).toLowerCase())) continue;
      // A 2.1 card becomes a 4.0 one, which has no ENCODING.
      lines.push(sameVersion ? raw : toDataUri(raw));
    }
  }
  for (const [prop, entries] of left) {
    // The keywords share a line, any other entry has its own.
    for (const some of prop === "keywords" ? [[...entries]] : [...entries].map((e) => [e])) {
      const group = groups.get(`${prop}/${some[0]?.[0]}`) ?? "";
      for (const l of EXTRAS[prop]!.write(some) ?? []) lines.push(group + lineText(l, v3));
    }
  }

  lines.push("END:VCARD");
  const inUse = new Set(lines.filter((l) => !GROUP_LABEL.test(l)).map((l) => groupOf(l).toLowerCase()));
  const labelOfNone = (l: string) => GROUP_LABEL.test(l) && labelled.has(groupOf(l).toLowerCase()) && !inUse.has(groupOf(l).toLowerCase());
  // Unchanged lines come straight from the stored card and can still
  // contain a lone carriage return. Escape it before folding the line.
  return lines.filter((l) => !labelOfNone(l)).map((l) => fold(l.replace(/\r/g, "\\n"))).join("\r\n") + "\r\n";
}

/** Lines of an existing vCard whose property we don't model, or with `managed` those we do (first VCARD only). */
export function unmanagedLines(text: string, managed = false): string[] {
  const out: string[] = [];
  let inCard = false;
  for (const raw of unfold(text).split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line) continue;
    const upper = line.toUpperCase();
    if (upper === "BEGIN:VCARD") {
      if (inCard) break; // only the first card in the resource
      inCard = true;
      continue;
    }
    if (upper === "END:VCARD") break;
    if (!inCard) continue;
    const parsed = parseLine(line);
    if (!parsed) continue;
    if (MANAGED_PROPS.has(parsed.name) !== managed) continue;
    out.push(line);
  }
  return out;
}

// Properties that hold a file, and the media type when TYPE names none.
const INLINE_PROPS: Record<string, { family: string; fallback: string }> = {
  PHOTO: { family: "image", fallback: "image/jpeg" },
  LOGO: { family: "image", fallback: "image/png" },
  SOUND: { family: "audio", fallback: "audio/ogg" },
  KEY: { family: "application", fallback: "application/octet-stream" },
};
// The names vCard 3.0 has for keys. The media type's own ("PGP-KEYS") is read too.
const KEY_TYPES: Record<string, string> = { pgp: "application/pgp-keys", x509: "application/x-x509-ca-cert" };

/**
 * A file written inside the card as vCard 2.1 and 3.0 do it (ENCODING=b or
 * BASE64, the format in TYPE), as the data: URI vCard 4.0 has for it; null
 * for any other line.
 */
function inlineFile(p: ParsedLine): { mediaType: string; uri: string } | null {
  const inline = Object.hasOwn(INLINE_PROPS, p.name) ? INLINE_PROPS[p.name] : undefined;
  const types = (p.params["TYPE"] ?? []).map((t) => t.toLowerCase());
  const base64 = [...(p.params["ENCODING"] ?? []).map((e) => e.toLowerCase()), ...types].some((e) => e === "b" || e === "base64");
  if (!inline || !base64) return null;
  const type = types.find((t) => !["b", "base64", "home", "work", "pref"].includes(t));
  const mediaType = !type
    ? inline.fallback
    : type.includes("/")
      ? type
      : p.name === "KEY"
        ? (Object.hasOwn(KEY_TYPES, type) ? KEY_TYPES[type]! : Object.values(KEY_TYPES).find((t) => t === `application/${type}`) ?? inline.fallback)
        : `${inline.family}/${type === "jpg" ? "jpeg" : type}`;
  return { mediaType, uri: `data:${mediaType};base64,${p.value.replace(/[ \t\r\n]+/g, "")}` };
}

/** A line of a vCard 2.1 for a 4.0 card: a file inside it becomes a data: URI, its other parameters stay. */
function toDataUri(line: string): string {
  const parsed = parseLine(line, true);
  const file = parsed && inlineFile(parsed);
  if (!file) return line;
  const head = line.slice(0, line.length - parsed.value.length - 1);
  const [name, ...params] = splitUnquoted(head, ";");
  const kept = params.filter((s) => s.includes("=") && !/^(?:ENCODING|TYPE|VALUE|MEDIATYPE)=/i.test(s));
  return `${[name, ...kept].join(";")}:${file.uri}`;
}

/** The TYPE a vCard 3.0 gives a file of this media type: what inlineFile reads as the same one. */
function fileType(name: string, mediaType: string): string[] {
  const { family, fallback } = INLINE_PROPS[name]!;
  const type = mediaType.toLowerCase();
  if (name === "KEY") {
    const known = Object.keys(KEY_TYPES).find((t) => KEY_TYPES[t] === type);
    return known ? [known.toUpperCase()] : !type || type === fallback ? [] : [type];
  }
  return type ? [type.startsWith(`${family}/`) ? type.slice(family.length + 1).toUpperCase() : type] : [];
}

/**
 * Only 4.0 has dates with parts left out, and a server can refuse the whole
 * card for one (Cyrus). A day without its year is written as Apple does, any
 * other as text.
 */
function dateInVersion3(params: NonNullable<OutLine["params"]>, value: string): { params: NonNullable<OutLine["params"]>; value: string } {
  const day = /^--(\d{2})(\d{2})$/.exec(value);
  if (day) return { params: { ...params, "X-APPLE-OMIT-YEAR": ["1604"] }, value: `1604-${day[1]}-${day[2]}` };
  return { params: /^(\d{4}(-\d{2})?|--\d{2}|---\d{2})$/.test(value) ? { ...params, VALUE: ["text"] } : params, value };
}

/** A 4.0 line as vCard 3.0 writes it (RFC 2426): TYPE=pref, a file as ENCODING=b, Apple's names for groups and social profiles. */
function toVersion3({ name, params = {}, value }: OutLine): OutLine {
  if (name === "KIND" || name === "MEMBER") return { name: `X-ADDRESSBOOKSERVER-${name}`, params, value };
  if (name === "SOCIALPROFILE") name = "X-SOCIALPROFILE";
  if (name === "BDAY" || name === "ANNIVERSARY" || name === "DEATHDATE") return { name, ...dateInVersion3(params, value) };
  const first = params["PREF"]?.[0] === "1";
  const types = [...(params["TYPE"] ?? []), ...(first ? ["pref"] : [])];
  const rest = { ...params, TYPE: types, PREF: first ? undefined : params["PREF"] };
  if (!Object.hasOwn(INLINE_PROPS, name) || !HAS_SCHEME.test(value)) return { name, params: rest, value };
  const comma = value.indexOf(",");
  const mediaType = /^data:([^;,]*)(?:;[^;,]*)*;base64$/i.exec(value.slice(0, Math.max(0, comma)))?.[1]?.trim();
  const data = value.slice(comma + 1).replace(/[ \t\r\n]+/g, "");
  if (mediaType === undefined || !data || /[^A-Za-z0-9+/=]/.test(data)) return { name, params: { ...rest, VALUE: ["uri"] }, value };
  return { name, params: { ENCODING: ["b"], ...rest, TYPE: [...fileType(name, mediaType), ...types] }, value: data };
}

function fullName(c: JsContact): string {
  if (c.name?.full) return c.name.full;
  const comps = c.name?.components ?? [];
  if (comps.length > 0) {
    const order = ["prefix", "title", "given", "given2", "middle", "additional", "surname", "surname2", "suffix", "credential", "generation"];
    const parts = order
      .flatMap((k) => comps.filter((x) => x.kind === k).map((x) => x.value))
      .filter(Boolean);
    if (parts.length > 0) return parts.join(" ");
  }
  const org = Object.values(c.organizations ?? {}).find((o) => o?.name)?.name;
  if (org) return org;
  const email = Object.values(c.emails ?? {}).find((e) => e?.address)?.address;
  if (email) return email;
  return "";
}

function contextTypes(ctx?: Record<string, boolean>): string[] {
  const out: string[] = [];
  if (!ctx) return out;
  if (ctx["private"] || ctx["home"]) out.push("home");
  if (ctx["work"]) out.push("work");
  return out;
}

function prefParam(pref?: number): string[] | undefined {
  if (typeof pref !== "number" || !Number.isFinite(pref)) return undefined;
  const v = Math.min(100, Math.max(1, Math.round(pref)));
  return [String(v)];
}

const STREET_KINDS = ["name", "street", "number", "block", "direction", "landmark"];
const PLAIN_FIELDS = ["street", "locality", "region", "postcode", "country"] as const;

/**
 * An address is handed out in three forms: components, plain fields and as one
 * text. A client that changes one form sends the others as they were, or
 * leaves them alone. This takes those out that no longer fit, the components
 * being the first to count. `before` is the card as stored, null for a new
 * one, and `patch` what the client sent for it.
 *
 * Clients of RFC 9553 know no plain fields and leave them all out. One that is
 * missing beside others was taken out.
 */
export function settleAddresses(card: Record<string, unknown>, before: JsContact | null, patch: Record<string, unknown> = {}): void {
  const addresses = (card["addresses"] ?? {}) as NonNullable<JsContact["addresses"]>;
  if (typeof addresses !== "object") return;
  for (const [id, a] of Object.entries(addresses)) {
    if (!a || typeof a !== "object") continue;
    const old = before?.addresses?.[id];
    const isNewIn = (form: (x: typeof a) => unknown) => !old || sortedJson(form(a)) !== sortedJson(form(old));
    const newComponents = !!a.components?.length && isNewIn((x) => withoutType(x.components));
    for (const field of PLAIN_FIELDS) if (patch[`addresses/${id}/${field}`] === null) a[field] = "";
    const sendsPlain = PLAIN_FIELDS.some((f) => a[f] != null);
    if (old && sendsPlain && !newComponents) for (const field of PLAIN_FIELDS) if (old[field]) a[field] ??= "";
    const newPlain = sendsPlain && isNewIn((x) => PLAIN_FIELDS.map((f) => x[f] ?? null));
    if (old && a.full === old.full && (newComponents || newPlain)) delete a.full;
    if (!newComponents) continue;
    const kinds = new Set(a.components!.map((c) => c.kind));
    const says = (field: string) => (field === "street" ? STREET_KINDS.some((k) => kinds.has(k)) : kinds.has(field));
    for (const field of PLAIN_FIELDS) if (says(field) || a[field] === old?.[field]) delete a[field];
  }
}

/** Clients may leave out the "@type" of a component, or give one. */
const withoutType = (components: Array<{ kind: string; value: string }> | undefined) => (components ?? []).map(({ kind, value }) => [kind, value]);

function addressFields(a: NonNullable<JsContact["addresses"]>[string]): string[] {
  // pobox;ext;street;locality;region;postcode;country
  const byKind = (...kinds: string[]) =>
    (a.components ?? [])
      .filter((x) => kinds.includes(x.kind))
      .map((x) => x.value)
      .filter(Boolean)
      .join(" ");
  const street = a.street ?? byKind(...STREET_KINDS);
  const ext = byKind("apartment", "floor", "building", "room", "subdistrict", "district");
  const pobox = byKind("postOfficeBox");
  const locality = a.locality ?? byKind("locality");
  const region = a.region ?? byKind("region");
  const postcode = a.postcode ?? byKind("postcode");
  const country = a.country ?? byKind("country");
  const fields = [pobox, ext, street, locality, region, postcode, country];
  if (fields.every((x) => !x) && a.full) fields[2] = a.full;
  return fields;
}

/**
 * A year that a stored card names as left out (X-APPLE-OMIT-YEAR) is none in
 * what a client sends for that date either: an older one was given the date
 * with it. `text` is the card as stored.
 */
export function settleDates(card: Record<string, unknown>, text: string): void {
  const dates = (card["anniversaries"] ?? {}) as NonNullable<JsContact["anniversaries"]>;
  if (typeof dates !== "object") return;
  for (const { key, raw } of storedLines(text, false)) {
    const an = key.startsWith("anniversaries/") ? dates[key.slice("anniversaries/".length)] : undefined;
    const omitted = Number(parseLine(raw, true)?.params["X-APPLE-OMIT-YEAR"]?.[0]);
    if (!an || !omitted) continue;
    const date = typeof an.date === "string" ? dateOf(an.date.trim()) : an.date;
    if (date && "year" in date && date.year === omitted) an.date = { "@type": "PartialDate", month: date.month, day: date.day };
  }
}

const DATE = /^(?:(\d{4})(?:-?(\d{2})-?(\d{2})|-(\d{2}))?|--(\d{2})(?:-?(\d{2}))?|---(\d{2}))(?:[T ]\d.*)?$/;

/**
 * The date of a BDAY, ANNIVERSARY or DEATHDATE (RFC 6350 §4.3) as RFC 9553
 * has it, or its text when it is none ("circa 1800"). One with a time in UTC
 * is a Timestamp. A time in another zone is left out: in UTC the birthday
 * could be the day before.
 */
function readDate(p: ParsedLine): AnniversaryDate | string | null {
  const text = unescapeValue(p.value).trim();
  const date = dateOf(text);
  if (!date) return text || null;
  // Apple gives a birthday without a year one, and says which.
  if ("year" in date && date.month && Number(p.params["X-APPLE-OMIT-YEAR"]?.[0]) === date.year) delete date.year;
  return date;
}

/** A date as vCard writes one; null for any other text. */
function dateOf(text: string): AnniversaryDate | null {
  const m = DATE.exec(text);
  if (!m) return null;
  if (/[T ].*Z$/i.test(text)) {
    const utc = readTime(text);
    if (utc) return { "@type": "Timestamp", utc };
  }
  const number = (...found: Array<string | undefined>) => {
    const n = found.find((x) => x !== undefined);
    return n === undefined ? undefined : Number(n);
  };
  const year = number(m[1]);
  const month = number(m[2], m[4], m[5]);
  const day = number(m[3], m[6], m[7]);
  if ((month !== undefined && (month < 1 || month > 12)) || (day !== undefined && (day < 1 || day > 31))) return null;
  return { "@type": "PartialDate", ...(year === undefined ? {} : { year }), ...(month ? { month } : {}), ...(day ? { day } : {}) };
}

/** A vCard timestamp as a UTCDateTime ("2026-12-26T19:05:03Z"); null when it is none. One without a zone counts as UTC. */
function readTime(value: string): string | null {
  const m = /^(\d{4})-?(\d{2})-?(\d{2})(?:[T ](\d{2}):?(\d{2})(?::?(\d{2}))?(?:[.,]\d+)?(Z|[+-]\d{2}(?::?\d{2})?)?)?$/i.exec(unescapeValue(value).trim());
  if (!m) return null;
  const [, year, month, day, h = "00", min = "00", s = "00", zone = "Z"] = m;
  const offset = /^Z$/i.test(zone) ? "Z" : `${zone.slice(0, 3)}:${zone.slice(3).replace(":", "") || "00"}`;
  const time = new Date(`${year}-${month}-${day}T${h}:${min}:${s}${offset}`);
  return Number.isNaN(time.getTime()) ? null : time.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function formatDate(d: string | AnniversaryDate | undefined): string | null {
  if (!d) return null;
  if (typeof d === "string") return d.trim() || null;
  if ("utc" in d && d.utc) return d.utc.replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const pd = d as { year?: number; month?: number; day?: number };
  const yy = pd.year != null ? String(pd.year).padStart(4, "0") : null;
  const mm = pd.month != null ? String(pd.month).padStart(2, "0") : null;
  const dd = pd.day != null ? String(pd.day).padStart(2, "0") : null;
  if (yy && mm && dd) return `${yy}${mm}${dd}`;
  if (yy && mm) return `${yy}-${mm}`;
  if (mm && dd) return `--${mm}${dd}`;
  if (yy) return yy;
  if (mm) return `--${mm}`;
  if (dd) return `---${dd}`;
  return null;
}

/** RFC 6350 §3.4: escape backslash, comma, semicolon and newline in a text value. */
export function escapeValue(v: string): string {
  return v
    .replace(/\\/g, "\\\\")
    .replace(/\r\n?|\n/g, "\\n")
    .replace(/,/g, "\\,")
    .replace(/;/g, "\\;");
}

/** Like escapeValue, for one field of a structured (`;`-separated) value. */
function escapeComponent(v: string): string {
  return escapeValue(v);
}

function quoteParam(v: string): string {
  // RFC 6868: the characters a parameter can't hold.
  const clean = v.replace(/\^/g, "^^").replace(/\r?\n|\r/g, "^n").replace(/"/g, "^'");
  return /[;:,]/.test(clean) ? `"${clean}"` : clean;
}

/** RFC 6350 §3.2: fold at 75 octets, continuation lines start with a space. */
export function fold(line: string): string {
  const bytes = Buffer.byteLength(line, "utf8");
  if (bytes <= 75) return line;
  // One byte for each character: no need to look at them one by one.
  if (bytes === line.length) return line.slice(0, 75) + line.slice(75).replace(/[\s\S]{1,74}/g, "\r\n $&");
  const out: string[] = [];
  let cur = "";
  let curLen = 0;
  const limit = 75;
  for (const ch of line) {
    const code = ch.codePointAt(0)!;
    const n = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    const budget = out.length === 0 ? limit : limit - 1;
    if (curLen + n > budget) {
      out.push(cur);
      cur = "";
      curLen = 0;
    }
    cur += ch;
    curLen += n;
  }
  if (cur) out.push(cur);
  return out.map((s, i) => (i === 0 ? s : " " + s)).join("\r\n");
}

function hashString(s: string): string {
  // Tiny non-cryptographic hash; only used to give synthesised UIDs some
  // stability. Real UIDs are taken straight from the vCard.
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = (h * 16777619) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}
