// JMAP for Sieve Scripts (RFC 9661) over ManageSieve (RFC 5804).
//
// ManageSieve knows a script by its name only. Ids are kept per name in the
// store (sieve_script), so a rename keeps the id. A blobId adds a hash of
// the body to the script's id: it is served from a live GETSCRIPT (see
// server.ts) for as long as the script has that body, and names nothing
// once it has another.
//
// The responder's script is listed like any other script, but only
// VacationResponse/set writes it (§4). It is called `vacation`; one still
// under its old name is listed as `vacation` and moved to that name before a
// SieveScript/set writes anything, unless a script the responder did not
// write holds it.
//
// Which script is the active one is ../../sieve/scripts.ts's to say. Where
// the server offers `include`, the responder's script is never it: the
// responder runs beside the active script, and activating its script
// switches the responder on without deactivating any other. Elsewhere it
// takes the active script's place, switched on as well.

import crypto from "node:crypto";
import { Buffer } from "node:buffer";
import type { AccountRow, Store } from "../../state/store.js";
import type { ProviderConfig } from "../../util/config.js";
import type { Credentials } from "../../auth/credentials.js";
import { encodeCounterState } from "../../state/states.js";
import { JmapError, accountNotFound, forbidden, invalidArguments } from "../errors.js";
import {
  MAX_SCRIPT_BYTES,
  MAX_SCRIPT_NAME_BYTES,
  SieveClient,
  SieveCommandError,
  humanText,
  type SieveScriptInfo,
} from "../../sieve/client.js";
import { activateScript, canInclude, hiddenNames, listScripts, scriptRenamed } from "../../sieve/scripts.js";
import {
  LEGACY_VACATION_SCRIPT_NAME,
  VACATION_SCRIPT_NAME,
  findResponder,
  followActiveScript,
  followRename,
  isVacationName,
  settleResponder,
  switchResponderOn,
  type Responder,
} from "../../sieve/vacation.js";
import { inTurn } from "../../sieve/turns.js";
import { changesOrCannotCalculate, resolveQueryStart, type ChangesResponse } from "./_shared.js";
import { log } from "../../util/log.js";

export interface SieveCtx {
  account: AccountRow;
  provider: ProviderConfig;
  creds: Credentials;
  store: Store;
}

export interface SieveScriptJson {
  id: string;
  name: string;
  blobId: string;
  isActive: boolean;
}

const PROPERTIES = ["id", "name", "blobId", "isActive"] as const;

/** A script as JMAP shows it: `stored` is its name on the server, `name` the one shown. */
interface Entry {
  name: string;
  stored: string;
  isActive: boolean;
  /** The responder's script, which SieveScript/set may activate and nothing more. */
  responder: boolean;
}

/**
 * The account's scripts as every method shows them. The responder's script
 * under its old name goes by `vacation` whenever that is where it belongs,
 * so its name and id are the same before and after it is moved.
 */
function entries(list: SieveScriptInfo[], responder: Responder): Entry[] {
  const alias = responder.name === LEGACY_VACATION_SCRIPT_NAME && responder.target === VACATION_SCRIPT_NAME;
  return list.map((s) => ({
    name: alias && s.name === LEGACY_VACATION_SCRIPT_NAME ? VACATION_SCRIPT_NAME : s.name,
    stored: s.name,
    isActive: s.active,
    responder: s.name === responder.name,
  }));
}

async function view(c: SieveClient): Promise<{ entries: Entry[]; responder: Responder }> {
  const list = await listScripts(c);
  const responder = await findResponder(c, list);
  return { entries: entries(list, responder), responder };
}

function blobIdOf(id: string, body: string): string {
  const hash = crypto.createHash("sha256").update(body).digest("base64url").slice(0, 12);
  return `${id}.${hash}`;
}

function scriptIdOfBlob(blobId: string): string | null {
  const dot = blobId.indexOf(".");
  return blobId.startsWith("S") && dot > 0 ? blobId.slice(0, dot) : null;
}

/** The name of the script a blobId names, or null when it names no script of this account. */
export function scriptNameFromBlobId(store: Store, accountId: number, blobId: string): string | null {
  const id = scriptIdOfBlob(blobId);
  return id === null ? null : store.sieveScriptName(accountId, id);
}

function sieveState(store: Store, accountId: number): string {
  return encodeCounterState(store.getState(accountId, "sieve"));
}

function session<T>(ctx: SieveCtx, fn: (c: SieveClient) => Promise<T>): Promise<T> {
  return inTurn(ctx.account.id, () => withClient(ctx, fn));
}

async function withClient<T>(ctx: SieveCtx, fn: (c: SieveClient) => Promise<T>): Promise<T> {
  if (!ctx.provider.sieve) throw forbidden();
  const c = new SieveClient({ ...ctx.provider.sieve, creds: ctx.creds });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.logout();
  }
}

/** A script's body; empty for one the server lists but will not give (some refuse an empty script). */
async function bodyOf(c: SieveClient, stored: string): Promise<string> {
  try {
    return await c.getScript(stored);
  } catch (e) {
    if (e instanceof SieveCommandError) return "";
    throw e;
  }
}

/**
 * The body a script's blobId stands for, or null. The data of a blobId is
 * immutable (RFC 8620 §6): the id of a body the script no longer has names
 * nothing, it does not give the body the script has now.
 */
async function scriptBlob(c: SieveClient, ctx: SieveCtx, blobId: string): Promise<string | null> {
  const id = scriptIdOfBlob(blobId);
  const name = id === null ? null : ctx.store.sieveScriptName(ctx.account.id, id);
  if (id === null || name === null) return null;
  const entry = (await view(c)).entries.find((e) => e.name === name);
  if (!entry) return null;
  const body = await bodyOf(c, entry.stored);
  return blobIdOf(id, body) === blobId ? body : null;
}

/** For the download route: the body `blobId` stands for, or null when it stands for none. */
export function fetchScriptBlob(ctx: SieveCtx, blobId: string): Promise<string | null> {
  return session(ctx, (c) => scriptBlob(c, ctx, blobId));
}

type Listed = Omit<SieveScriptJson, "blobId"> & { blobId?: string };

/** The account's scripts. A blobId takes a GETSCRIPT per script, so it is read only when asked for. */
async function listAll(c: SieveClient, ctx: SieveCtx, withBlobs: boolean): Promise<Listed[]> {
  const { entries: shown, responder } = await view(c);
  const ids = ctx.store.sieveScriptIds(ctx.account.id, shown.map((e) => e.name));
  const out: Listed[] = [];
  for (const e of shown) {
    const id = ids.get(e.name)!;
    const listed: Listed = { id, name: e.name, isActive: e.isActive };
    if (withBlobs) {
      const body = e.responder && responder.body !== null ? responder.body : await bodyOf(c, e.stored);
      listed.blobId = blobIdOf(id, body);
    }
    out.push(listed);
  }
  return out;
}

// -- SieveScript/get ---------------------------------------------------------

export async function sieveScriptGet(
  args: { accountId: string; ids?: string[] | null; properties?: string[] | null },
  ctx: SieveCtx,
): Promise<{ accountId: string; state: string; list: Partial<SieveScriptJson>[]; notFound: string[] }> {
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();
  const wanted = args.properties ?? PROPERTIES;
  const unknown = wanted.filter((p) => !(PROPERTIES as readonly string[]).includes(p));
  if (unknown.length) throw invalidArguments(`unknown properties: ${unknown.join(", ")}`);
  const all = await session(ctx, (c) => listAll(c, ctx, wanted.includes("blobId")));
  const picked = args.ids ? all.filter((s) => args.ids!.includes(s.id)) : all;
  const list = picked.map((s) => {
    const out: Partial<SieveScriptJson> = { id: s.id };
    for (const p of wanted) (out as Record<string, unknown>)[p] = s[p as keyof Listed];
    return out;
  });
  const notFound = args.ids ? args.ids.filter((id) => !all.some((s) => s.id === id)) : [];
  return { accountId: args.accountId, state: sieveState(ctx.store, ctx.account.id), list, notFound };
}

// -- SieveScript/query -------------------------------------------------------

interface QueryArgs {
  accountId: string;
  filter?: { name?: unknown; isActive?: unknown } | null;
  sort?: { property?: unknown; isAscending?: unknown }[] | null;
  position?: number | null;
  anchor?: string | null;
  anchorOffset?: number | null;
  limit?: number | null;
  calculateTotal?: boolean | null;
}

export async function sieveScriptQuery(args: QueryArgs, ctx: SieveCtx) {
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();
  const filter = args.filter ?? {};
  for (const key of Object.keys(filter)) {
    if (key !== "name" && key !== "isActive") throw new JmapError("unsupportedFilter", `unknown filter property ${key}`);
  }
  if (filter.name !== undefined && typeof filter.name !== "string") throw new JmapError("unsupportedFilter", "name is a String");
  if (filter.isActive !== undefined && typeof filter.isActive !== "boolean") {
    throw new JmapError("unsupportedFilter", "isActive is a Boolean");
  }
  for (const s of args.sort ?? []) {
    if (s.property !== "name" && s.property !== "isActive") throw new JmapError("unsupportedSort");
  }
  // RFC 8620 §5.5: a negative limit is an error, not an empty page.
  if (args.limit != null && (!Number.isInteger(args.limit) || args.limit < 0)) {
    throw invalidArguments("limit must be an UnsignedInt");
  }
  const all = await session(ctx, (c) => listAll(c, ctx, false));
  const needle = typeof filter.name === "string" ? filter.name.toLowerCase() : null;
  const matches = all.filter(
    (s) =>
      (needle === null || s.name.toLowerCase().includes(needle)) &&
      (filter.isActive === undefined || s.isActive === filter.isActive),
  );
  for (const s of [...(args.sort ?? [])].reverse()) {
    const sign = s.isAscending === false ? -1 : 1;
    matches.sort((a, b) =>
      s.property === "name" ? sign * a.name.localeCompare(b.name) : sign * (Number(a.isActive) - Number(b.isActive)),
    );
  }
  const total = matches.length;
  const ids = matches.map((s) => s.id);
  const position = resolveQueryStart(ids, {
    position: args.position ?? undefined,
    anchor: args.anchor ?? undefined,
    anchorOffset: args.anchorOffset ?? undefined,
  });
  const end = args.limit != null ? position + args.limit : total;
  return {
    accountId: args.accountId,
    queryState: sieveState(ctx.store, ctx.account.id),
    canCalculateChanges: false,
    position,
    ids: ids.slice(position, end),
    ...(args.calculateTotal ? { total } : {}),
  };
}

// -- SieveScript/set ---------------------------------------------------------

interface SetError {
  type: string;
  description?: string;
  properties?: string[];
  existingId?: string;
}

function setError(type: string, description?: string, properties?: string[]): SetError {
  return { type, ...(description ? { description } : {}), ...(properties ? { properties } : {}) };
}

// How Cyrus and Dovecot word a name they will not have ("Invalid script
// name", "Invalid new Sieve script name 'a/b'."); they send no response
// code with it. RFC 9661 §2.1 leaves such a policy, a slash for both, to
// the server.
const NAME_REFUSED = /^invalid (?:\w+ )*script name\b/i;

/** A ManageSieve refusal in the SetError vocabulary of RFC 9661 §2.4. */
function errorFor(e: unknown): SetError {
  if (e instanceof SieveCommandError) {
    const text = humanText(e.response);
    if (e.code === "QUOTA/MAXSIZE") return setError("tooLarge", text, ["blobId"]);
    if (e.code?.startsWith("QUOTA")) return setError("overQuota", text);
    if (e.code === "NONEXISTENT") return setError("notFound");
    if (e.code === "ACTIVE") return setError("sieveIsActive");
    if (e.code === "ALREADYEXISTS") return setError("alreadyExists", text, ["name"]);
    if (e.code === null && NAME_REFUSED.test(text)) return setError("invalidProperties", text, ["name"]);
    if ((e.verb === "PUTSCRIPT" || e.verb === "CHECKSCRIPT") && e.code !== "TRYLATER") return setError("invalidSieve", text);
    return setError("serverFail", text);
  }
  if (e instanceof JmapError) return setError(e.type, e.message);
  return setError("serverFail", (e as Error)?.message);
}

/**
 * Why a write of `body` failed. A PUTSCRIPT refused without a response code
 * is a script that does not compile, or one the server could not store: it
 * answers both with a bare NO. Where it has CHECKSCRIPT the script is checked
 * on its own, and one that passes was not the reason.
 */
async function writeError(c: SieveClient, e: unknown, body: string | null): Promise<SetError> {
  const error = errorFor(e);
  if (error.type !== "invalidSieve" || body === null || !c.supportsCheck()) return error;
  if (!(e instanceof SieveCommandError) || e.verb !== "PUTSCRIPT" || e.code !== null) return error;
  try {
    await c.checkScript(body);
  } catch (refused) {
    return refused instanceof SieveCommandError ? error : errorFor(refused);
  }
  return setError("serverFail", error.description);
}

interface SetArgs {
  accountId: string;
  ifInState?: string | null;
  create?: Record<string, { name?: unknown; blobId?: unknown }> | null;
  /** Each a whole SieveScript or the properties to change, `name` and `blobId`. */
  update?: Record<string, { name?: unknown; blobId?: unknown }> | null;
  destroy?: string[] | null;
  /** The script to activate once everything else succeeded, or "#<creation id>". */
  onSuccessActivateScript?: string | null;
  onSuccessDeactivateScript?: boolean | null;
}

interface SetResponse {
  accountId: string;
  oldState: string;
  newState: string;
  created: Record<string, Partial<SieveScriptJson>> | null;
  updated: Record<string, Partial<SieveScriptJson> | null> | null;
  destroyed: string[] | null;
  notCreated: Record<string, SetError> | null;
  notUpdated: Record<string, SetError> | null;
  notDestroyed: Record<string, SetError> | null;
}

// RFC 9661 §2.1: names ManageSieve could not carry.
const FORBIDDEN_NAME_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

function checkName(name: unknown): string | SetError {
  if (typeof name !== "string" || name.length === 0) return setError("invalidProperties", "name must be a non-empty String", ["name"]);
  if (Buffer.byteLength(name, "utf8") > MAX_SCRIPT_NAME_BYTES) return setError("invalidProperties", "name is too long", ["name"]);
  if (FORBIDDEN_NAME_CHARS.test(name)) return setError("invalidProperties", "name contains a control character", ["name"]);
  if (isVacationName(name)) {
    return setError("forbidden", `"${VACATION_SCRIPT_NAME}" is the vacation response's script, set through VacationResponse/set`, ["name"]);
  }
  return name;
}

/**
 * What a create or update may not carry: a property SieveScript does not
 * have, or a server-set one with another value than the server's
 * (RFC 8620 §5.3).
 */
function strayProperties(spec: unknown, current: { id?: string; isActive: boolean }): SetError | null {
  if (typeof spec !== "object" || spec === null || Array.isArray(spec)) return setError("invalidProperties", "not an object");
  const given = spec as Record<string, unknown>;
  const stray = Object.keys(given).filter((key) => {
    if (key === "name" || key === "blobId") return false;
    if (key === "id") return given.id !== current.id;
    if (key === "isActive") return given.isActive !== current.isActive;
    return true;
  });
  return stray.length ? setError("invalidProperties", "properties the client cannot set", stray) : null;
}

/**
 * The script a blobId stands for: an upload, or the body of one of the
 * account's scripts, since any blob of the account may be used
 * (RFC 8620 §6).
 */
async function loadBlob(c: SieveClient, ctx: SieveCtx, blobId: unknown): Promise<string | SetError> {
  if (typeof blobId !== "string" || !blobId) return setError("invalidProperties", "blobId is required", ["blobId"]);
  const up = ctx.store.getUpload(blobId, ctx.account.id);
  if (up) {
    if (up.body.length > MAX_SCRIPT_BYTES) return setError("tooLarge", undefined, ["blobId"]);
    return up.body.toString("utf8");
  }
  return (await scriptBlob(c, ctx, blobId)) ?? setError("blobNotFound", undefined, ["blobId"]);
}

/**
 * Stores `body` as `to` and removes `from`: the rename RFC 5804 §2.11
 * describes for a server without RENAMESCRIPT. A step that fails takes the
 * copy away again, so the script is under one name either way.
 */
async function moveByCopy(c: SieveClient, from: string, to: string, body: string, active: boolean): Promise<void> {
  await c.putScript(to, body);
  try {
    if (active) await activateScript(c, to);
    await c.deleteScript(from);
  } catch (e) {
    if (active) await activateScript(c, from).catch(() => undefined);
    await c.deleteScript(to).catch(() => undefined);
    throw e;
  }
}

/**
 * Gives a script a new name, a new body, or both. Both are applied or
 * neither is (RFC 8620 §5.3): the body is compiled before the rename, which
 * leaves the PUTSCRIPT after it little to fail on, and the name is put back
 * if it does.
 */
async function applyUpdate(c: SieveClient, entry: Entry, name: string | null, body: string | null): Promise<void> {
  const from = entry.stored;
  if (name === null) {
    if (body !== null) await c.putScript(from, body);
    return;
  }
  if (!c.supportsRename()) {
    await moveByCopy(c, from, name, body ?? (await c.getScript(from)), entry.isActive);
    return;
  }
  if (body === null) {
    await c.renameScript(from, name);
    return;
  }
  await c.checkScript(body);
  await c.renameScript(from, name);
  try {
    await c.putScript(name, body);
  } catch (e) {
    await c.renameScript(name, from).catch((undone) => {
      log.warn({ err: (undone as Error).message }, "SieveScript/set could not put a script's name back");
    });
    throw e;
  }
}

export async function sieveScriptSet(args: SetArgs, ctx: SieveCtx): Promise<SetResponse> {
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();
  return inTurn(ctx.account.id, () => setInTurn(args, ctx));
}

async function setInTurn(args: SetArgs, ctx: SieveCtx): Promise<SetResponse> {
  const oldState = sieveState(ctx.store, ctx.account.id);
  if (args.ifInState != null && args.ifInState !== oldState) throw new JmapError("stateMismatch");

  const out: SetResponse = {
    accountId: args.accountId,
    oldState,
    newState: oldState,
    created: null,
    updated: null,
    destroyed: null,
    notCreated: null,
    notUpdated: null,
    notDestroyed: null,
  };
  const accountId = ctx.account.id;
  let changed = false;
  // Which script is active, and what the active one includes, is what
  // VacationResponse/get answers as isEnabled, from a copy it keeps until
  // its own state moves.
  let switched = false;
  const moveStates = () => {
    ctx.store.bumpState(accountId, "sieve");
    if (switched) ctx.store.bumpState(accountId, "vacation");
  };

  try {
    await withClient(ctx, async (c) => {
      const moved = await settleResponder(c, await listScripts(c));
      if (moved.wrote) changed = switched = true;
      let shown = entries(moved.list, moved.responder);
      let ids = ctx.store.sieveScriptIds(accountId, shown.map((e) => e.name));
      const entryOf = (id: string) => shown.find((e) => ids.get(e.name) === id) ?? null;
      const createdIds = new Map<string, string>();

      const hidden = await hiddenNames(c);
      const taken = (name: string): SetError | null => {
        if (hidden.includes(name)) return setError("alreadyExists", `a script named "${name}" exists`, ["name"]);
        const existing = shown.find((e) => e.name === name);
        return existing ? { ...setError("alreadyExists", `a script named "${name}" exists`, ["name"]), existingId: ids.get(existing.name)! } : null;
      };

      // -- create
      for (const [creationId, spec] of Object.entries(args.create ?? {})) {
        const refuse = (error: SetError) => void ((out.notCreated ??= {})[creationId] = error);
        const stray = strayProperties(spec, { isActive: false });
        if (stray) {
          refuse(stray);
          continue;
        }
        const name = spec.name == null ? freeName([...shown, ...hidden.map((n) => ({ name: n }))]) : checkName(spec.name);
        if (typeof name !== "string") {
          refuse(name);
          continue;
        }
        const clash = taken(name);
        if (clash) {
          refuse(clash);
          continue;
        }
        const body = await loadBlob(c, ctx, spec.blobId);
        if (typeof body !== "string") {
          refuse(body);
          continue;
        }
        try {
          await c.putScript(name, body);
          shown = [...shown, { name, stored: name, isActive: false, responder: false }];
          ids = ctx.store.sieveScriptIds(accountId, shown.map((e) => e.name));
          const id = ids.get(name)!;
          createdIds.set(creationId, id);
          changed = true;
          (out.created ??= {})[creationId] = { id, name, blobId: blobIdOf(id, body), isActive: false };
        } catch (e) {
          log.warn({ err: (e as Error).message, creationId }, "SieveScript/set create failed");
          refuse(await writeError(c, e, body));
        }
      }

      // -- update
      for (const [id, spec] of Object.entries(args.update ?? {})) {
        const refuse = (error: SetError) => void ((out.notUpdated ??= {})[id] = error);
        const entry = entryOf(id);
        if (entry === null) {
          refuse(setError("notFound"));
          continue;
        }
        if (entry.responder) {
          refuse(setError("forbidden", "the vacation response's script changes through VacationResponse/set"));
          continue;
        }
        const stray = strayProperties(spec, { id, isActive: entry.isActive });
        if (stray) {
          refuse(stray);
          continue;
        }
        let name: string | null = null;
        if (spec.name !== undefined && spec.name !== entry.name) {
          const checked = checkName(spec.name);
          if (typeof checked !== "string") {
            refuse(checked);
            continue;
          }
          const clash = taken(checked);
          if (clash) {
            refuse(clash);
            continue;
          }
          name = checked;
        }
        let body: string | null = null;
        if (spec.blobId !== undefined) {
          const loaded = await loadBlob(c, ctx, spec.blobId);
          if (typeof loaded !== "string") {
            refuse(loaded);
            continue;
          }
          body = loaded;
        }
        try {
          const from = entry.stored;
          const prior = name !== null && body !== null && canInclude(c) ? await bodyOf(c, from) : null;
          await applyUpdate(c, entry, name, body);
          if (name !== null) {
            try {
              await scriptRenamed(c, from, name);
            } catch (e) {
              changed = true;
              try {
                if (c.supportsRename()) {
                  await c.renameScript(name, from);
                  if (prior !== null) await c.putScript(from, prior);
                } else {
                  await moveByCopy(c, name, from, prior ?? (await c.getScript(name)), entry.isActive);
                }
                await scriptRenamed(c, name, from);
              } catch {
                switched = true;
                throw new JmapError("serverPartialFail", "Check the active filter and its include before retrying");
              }
              const masterErr = errorFor(e);
              throw masterErr.type === "invalidSieve"
                ? new JmapError("serverFail", masterErr.description ?? "Failed to update active filter include")
                : e;
            }
            ctx.store.renameSieveScript(accountId, id, name);
            entry.name = entry.stored = name;
            ids = ctx.store.sieveScriptIds(accountId, shown.map((e) => e.name));
            const running = shown.find((e) => e.responder && e.isActive);
            if (running) {
              await followRename(c, running.stored, from, name).catch((e) => {
                log.warn({ err: (e as Error).message }, "SieveScript/set could not tell the responder of a rename");
              });
            }
          }
          if (name !== null || body !== null) changed = true;
          if (body !== null && entry.isActive) switched = true;
          (out.updated ??= {})[id] = body !== null ? { blobId: blobIdOf(id, body) } : null;
        } catch (e) {
          if (e instanceof JmapError && e.type === "serverPartialFail") throw e;
          log.warn({ err: (e as Error).message, id }, "SieveScript/set update failed");
          const error = await writeError(c, e, body);
          if (error.type === "alreadyExists" && name !== null) {
            // Another client took the name since the listing.
            shown = [...shown, { name, stored: name, isActive: false, responder: false }];
            ids = ctx.store.sieveScriptIds(accountId, shown.map((e) => e.name));
            error.existingId = ids.get(name)!;
          }
          // A rename that failed part of the way may have left its copy behind.
          if (name !== null) changed = true;
          refuse(error);
        }
      }

      // -- destroy
      for (const id of args.destroy ?? []) {
        const refuse = (error: SetError) => void ((out.notDestroyed ??= {})[id] = error);
        const entry = entryOf(id);
        if (entry === null) {
          refuse(setError("notFound"));
          continue;
        }
        if (entry.responder) {
          refuse(setError("forbidden", "the vacation response's script changes through VacationResponse/set"));
          continue;
        }
        if (entry.isActive) {
          refuse(setError("sieveIsActive"));
          continue;
        }
        try {
          await c.deleteScript(entry.stored);
          shown = shown.filter((e) => e !== entry);
          ids = ctx.store.sieveScriptIds(accountId, shown.map((e) => e.name));
          changed = true;
          (out.destroyed ??= []).push(id);
        } catch (e) {
          log.warn({ err: (e as Error).message, id }, "SieveScript/set destroy failed");
          refuse(errorFor(e));
        }
      }

      // The responder runs once whatever became of the active script.
      const settle = async () => {
        if (changed) await followActiveScript(c);
      };

      // -- activation (§2.4): only when every create, update and destroy
      // succeeded; deactivation first, and an id that names no script is ignored.
      if (out.notCreated || out.notUpdated || out.notDestroyed) return settle();
      const report = (entry: Entry, isActive: boolean) => {
        entry.isActive = isActive;
        const id = ids.get(entry.name)!;
        const creationId = [...createdIds].find(([, v]) => v === id)?.[0];
        if (creationId && out.created?.[creationId]) {
          out.created[creationId].isActive = isActive;
          return;
        }
        (out.updated ??= {})[id] = { ...(out.updated?.[id] ?? {}), isActive };
      };
      const ref = args.onSuccessActivateScript;
      const targetId = ref == null ? null : ref.startsWith("#") ? (createdIds.get(ref.slice(1)) ?? null) : ref;
      const target = targetId === null ? null : entryOf(targetId);
      let active = shown.find((e) => e.isActive) ?? null;
      if (args.onSuccessDeactivateScript && active !== null && active !== target) {
        await activateScript(c, null);
        report(active, false);
        active = null;
        changed = switched = true;
      }
      if (target?.responder) {
        // Its script, written anew, has another blobId. Where the server
        // offers `include` it runs beside the active script, and nothing is
        // deactivated.
        if (await switchResponderOn(c)) {
          changed = switched = true;
          const id = ids.get(target.name)!;
          (out.updated ??= {})[id] = { ...(out.updated?.[id] ?? {}), blobId: blobIdOf(id, await bodyOf(c, target.stored)) };
          if (!canInclude(c) && target !== active) {
            if (active !== null) report(active, false);
            report(target, true);
          }
        }
      } else if (target !== null && target !== active) {
        await activateScript(c, target.stored);
        if (active !== null) report(active, false);
        report(target, true);
        changed = switched = true;
      }
      await settle();
    });
  } catch (e) {
    // A failure past the first write, a refused SETACTIVE for one, cannot be
    // a plain method error: those promise that nothing changed, with the one
    // exception of serverPartialFail (RFC 8620 §3.6.2).
    if (!changed) throw e;
    moveStates();
    log.warn({ err: (e as Error).message }, "SieveScript/set failed after it had written");
    throw new JmapError("serverPartialFail", (e as Error).message);
  }

  if (changed) {
    moveStates();
    out.newState = sieveState(ctx.store, accountId);
  }
  return out;
}

/** A name no script has, for a create that gives none. */
function freeName(list: { name: string }[]): string {
  for (let n = 1; ; n++) {
    const name = `script-${n}`;
    if (!list.some((s) => s.name === name)) return name;
  }
}

// -- SieveScript/validate ----------------------------------------------------

export async function sieveScriptValidate(
  args: { accountId: string; blobId: string },
  ctx: SieveCtx,
): Promise<{ accountId: string; error: SetError | null }> {
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();
  const error = await session(ctx, async (c) => {
    const body = await loadBlob(c, ctx, args.blobId);
    if (typeof body !== "string") return body;
    try {
      await check(c, body);
      return null;
    } catch (e) {
      // Anything but a verdict on the script (a quota, a busy server) is the call's failure.
      if (e instanceof SieveCommandError && e.code === null) return setError("invalidSieve", humanText(e.response));
      throw e;
    }
  });
  return { accountId: args.accountId, error };
}

/** CHECKSCRIPT (RFC 5804 §2.12), or a store under a scratch name and its removal without it. */
async function check(c: SieveClient, body: string): Promise<void> {
  if (c.supportsCheck()) {
    await c.checkScript(body);
    return;
  }
  const scratch = `legacy-proxy-check-${crypto.randomUUID()}`;
  await c.putScript(scratch, body);
  await c.deleteScript(scratch);
}

// -- SieveScript/changes -----------------------------------------------------

export async function sieveScriptChanges(
  args: { accountId: string; sinceState: string },
  ctx: { account: AccountRow; store: Store },
): Promise<ChangesResponse> {
  if (args.accountId !== String(ctx.account.id)) throw accountNotFound();
  return changesOrCannotCalculate(args.accountId, args.sinceState, sieveState(ctx.store, ctx.account.id));
}
