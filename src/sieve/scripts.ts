// Which of an account's Sieve scripts run. A ManageSieve server runs one
// active script per user (RFC 5804); SieveScript/* and the vacation
// responder read that slot and move it through this module only.
//
// Where the server offers `include` (RFC 6609), the responder's script never
// takes the slot. Switching the responder on puts a master there (./master.ts)
// that includes the script that was active and the responder's; from then on
// the script SieveScript/* shows as the active one is the one the master
// includes, and the master itself is not listed. The responder's line is left
// out while the active script includes the responder's script on its own, as
// a client does to narrow who is answered: two vacation actions for one
// message fail the script (RFC 5230 §4.7).
//
// Without `include` the slot goes from one script to another by SETACTIVE,
// the responder's among them.

import { SieveCommandError, isNonexistent, type SieveClient, type SieveScriptInfo } from "./client.js";
import { JmapError } from "../jmap/errors.js";
import {
  MASTER_NAME,
  activate,
  activeScript,
  build,
  excludeResponder,
  includeResponder,
  includes,
  isMaster,
  rename,
  scriptIncludes,
} from "./master.js";

/** Whether the server can run a master: it announces `include`. */
export function canInclude(client: SieveClient): boolean {
  return client.serverCapabilities().extensions.some((e) => e.toLowerCase() === "include");
}

interface Master {
  name: string;
  body: string;
}

interface Scripts {
  /** Every script on the server. */
  all: SieveScriptInfo[];
  /** The active script when it is a master. */
  master: Master | null;
}

/** A script's body, or null for one that is gone or that the server will not give. */
async function read(client: SieveClient, name: string): Promise<string | null> {
  try {
    return await client.getScript(name);
  } catch (e) {
    if (e instanceof SieveCommandError) return null;
    throw e;
  }
}

async function load(client: SieveClient): Promise<Scripts> {
  const all = await client.listScripts();
  const active = all.find((s) => s.active);
  const body = active ? await read(client, active.name) : null;
  return { all, master: active && body !== null && isMaster(body) ? { name: active.name, body } : null };
}

/** The script that runs as the active one: the one the master includes, or the one in the slot. */
function activeOf({ all, master }: Scripts): string | null {
  return master ? activeScript(master.body) : (all.find((s) => s.active)?.name ?? null);
}

/** Whether the script `script` includes the script `name` on its own. */
async function includesOnItsOwn(client: SieveClient, script: string | null, name: string): Promise<boolean> {
  if (script === null || script === name) return false;
  const body = await read(client, script);
  return body !== null && scriptIncludes(body, name);
}

/**
 * The name for a new master: MASTER_NAME, or the first free `main-N` while a
 * script that is not a master holds it.
 */
async function freeMasterName(client: SieveClient, all: SieveScriptInfo[]): Promise<string> {
  if (!all.some((s) => s.name === MASTER_NAME)) return MASTER_NAME;
  try {
    if (isMaster(await client.getScript(MASTER_NAME))) return MASTER_NAME;
  } catch (e) {
    if (isNonexistent(e)) return MASTER_NAME;
    throw e;
  }
  for (let n = 1; ; n++) {
    const name = `${MASTER_NAME}-${n}`;
    if (!all.some((s) => s.name === name)) return name;
  }
}

/**
 * The account's scripts, the one that runs as the active one flagged
 * `active`. A master is left out: the script it includes is the active one.
 */
export async function listScripts(client: SieveClient): Promise<SieveScriptInfo[]> {
  if (!canInclude(client)) return client.listScripts();
  const scripts = await load(client);
  const { all, master } = scripts;
  if (!master) return all;
  const active = activeOf(scripts);
  return all.filter((s) => s.name !== master.name).map((s) => ({ name: s.name, active: s.name === active }));
}

/** The names no script can be given though listScripts shows none under them: the master's. */
export async function hiddenNames(client: SieveClient): Promise<string[]> {
  if (!canInclude(client)) return [];
  const { master } = await load(client);
  return master ? [master.name] : [];
}

/**
 * Makes `name` the script that runs as the active one; null leaves none
 * (RFC 5804 §2.8). Under a master that is its line for the active script,
 * and the responder's line stays as it is.
 */
export async function activateScript(client: SieveClient, name: string | null): Promise<void> {
  const master = canInclude(client) ? (await load(client)).master : null;
  if (!master) return client.setActive(name ?? "");
  const next = activate(master.body, name);
  if (next !== master.body) await client.putScript(master.name, next);
}

/** Has the master name `to` where it named `from`, once the script has been renamed. */
export async function scriptRenamed(client: SieveClient, from: string, to: string): Promise<void> {
  if (!canInclude(client)) return;
  const { master } = await load(client);
  if (!master) return;
  const next = rename(master.body, from, to);
  if (next !== master.body) await client.putScript(master.name, next);
}

/**
 * Has the master run the responder's script `name` beside the active
 * script, or not. No other line of the master changes and no other script
 * stops running. Its line is left out while the active script includes the
 * responder's script on its own. Without a master, one is written when
 * `create` is set and the responder is on: it includes the script that was
 * active, and takes its place in the slot.
 */
async function switchIncluded(client: SieveClient, name: string, on: boolean, create: boolean): Promise<void> {
  const scripts = await load(client);
  const active = activeOf(scripts);
  const direct = on && !(await includesOnItsOwn(client, active, name));
  if (scripts.master) {
    const { master } = scripts;
    const next = direct ? includeResponder(master.body, name) : excludeResponder(master.body, name);
    if (next !== master.body) await client.putScript(master.name, next);
    return;
  }
  if (!on || !create) return;
  const master = await freeMasterName(client, scripts.all);
  const body = build(active === name ? null : active);
  await client.putScript(master, direct ? includeResponder(body, name) : body);
  await client.setActive(master);
}

/**
 * Stores the responder's script and has it run, or not, beside the active
 * script (see switchIncluded). Answers false, with nothing stored, where
 * there can be no master.
 */
export async function storeIncluded(client: SieveClient, name: string, body: string, on: boolean): Promise<boolean> {
  if (!canInclude(client)) return false;
  await client.putScript(name, body);
  try {
    await switchIncluded(client, name, on, true);
  } catch (e) {
    throw new JmapError("serverPartialFail", (e as Error).message);
  }
  return true;
}

/**
 * Brings the master's line for the responder's script `name` in step with
 * the active script, which has changed or has another body: the responder,
 * on, runs once. Without a master nothing is written.
 */
export async function keepIncluded(client: SieveClient, name: string, on: boolean): Promise<void> {
  if (canInclude(client)) await switchIncluded(client, name, on, false);
}

/**
 * Whether the responder's script `name` runs without holding the slot:
 * from the master, or from the active script that includes it on its own.
 */
export async function runsIncluded(client: SieveClient, name: string): Promise<boolean> {
  if (!canInclude(client)) return false;
  const scripts = await load(client);
  if (scripts.master && includes(scripts.master.body, name)) return true;
  return includesOnItsOwn(client, activeOf(scripts), name);
}

/**
 * Takes the responder's script `name` out of the slot it holds, on a server
 * that can run a master: one is written that includes it, with the script
 * `previous` it took the slot from when that is still there. Answers
 * whether it wrote one.
 */
export async function leaveSlot(client: SieveClient, name: string, previous: string | null): Promise<boolean> {
  if (!canInclude(client)) return false;
  const all = await client.listScripts();
  if (!all.some((s) => s.active && s.name === name)) return false;
  const carried = previous !== null && previous !== name && all.some((s) => s.name === previous) ? previous : null;
  const body = build(carried);
  const master = await freeMasterName(client, all);
  await client.putScript(master, (await includesOnItsOwn(client, carried, name)) ? body : includeResponder(body, name));
  await client.setActive(master);
  return true;
}
