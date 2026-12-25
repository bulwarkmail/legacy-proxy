// What the proxy's own page saves: the mail servers and the admin password's
// hash, in DATA_DIR/settings.json, readable by the proxy's user only.
//
// Others write the file too: the command that forgets the password, a second
// container on the same volume. So a change is made on what the file holds at
// that moment, under a lock, and a file that changed is read again.
//
// A file that is missing, empty or broken while the proxy runs says nothing
// about what an admin wants (a volume that went away, a full disk, an editor
// in the middle of saving). The settings read last stay in use then.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ProviderConfig } from "../util/config.js";
import { validateProviders } from "../auth/providers.js";
import { ownerOnly, writeProblem } from "../util/keys.js";
import { log } from "../util/log.js";

export const SETTINGS_FILE = "settings.json";
const LOCK_WAIT_MS = 2_000;
const LOCK_STALE_MS = 10_000;

export interface Settings {
  version: 1;
  /** scrypt, see admin/password.ts. */
  adminPassword?: string;
  servers: Record<string, ProviderConfig>;
}
/** What a file holds. One without `servers` says nothing about them (forgetPassword). */
type Saved = Omit<Settings, "servers"> & Partial<Pick<Settings, "servers">>;
/** `missing`: the file is gone. `broken`: it is there and can't be read. */
export type SettingsProblem = "missing" | "broken";
export type SettingsChange = Partial<Omit<Settings, "version">>;

export class SettingsFile {
  readonly file: string;
  private current: Settings;
  private stamp: string;
  private trouble: SettingsProblem | null = null;

  /** Reads the file; throws when it is there and can't be used, so nothing is overwritten. */
  constructor(private readonly dataDir: string) {
    this.file = path.join(dataDir, SETTINGS_FILE);
    if (fs.existsSync(this.file)) ownerOnly([this.file]);
    this.stamp = this.stat();
    this.current = { servers: {}, ...(this.read() ?? { version: 1 }) };
  }

  /** What is wrong with the file, while the settings from before are in use. */
  problem(): SettingsProblem | null {
    this.get();
    return this.trouble;
  }

  private hasContent(): boolean {
    return !!this.current.adminPassword || Object.keys(this.current.servers).length > 0;
  }

  /** The settings as the file has them now, or as it had them last when it can't be used. */
  get(): Readonly<Settings> {
    const stamp = this.stat();
    if (stamp !== this.stamp) {
      this.stamp = stamp;
      try {
        const now = this.read();
        this.trouble = now || !this.hasContent() ? null : "missing";
        if (now) this.current = { servers: this.current.servers, ...now };
        if (now && !now.servers) this.update(() => ({}));
        else if (this.trouble) log.error({ file: this.file }, "the settings file is gone; going on with the settings from before, which are written again with the next change");
      } catch (e) {
        this.trouble = "broken";
        log.error({ err: (e as Error).message }, "the changed settings can't be used; going on with the ones from before");
      }
    }
    return this.current;
  }

  /**
   * Saves what `change` makes of the settings in the file, or nothing when it
   * returns null. The settings stay as they were when that fails.
   */
  update(change: (current: Readonly<Settings>) => SettingsChange | null): boolean {
    const unlock = this.lock();
    try {
      // Gone: the settings in memory are the last anyone has, and are saved with the change.
      const saved = this.read();
      const now: Settings = saved ? { servers: this.current.servers, ...saved } : this.current;
      const wanted = change(now);
      if (!wanted) return false;
      const next: Settings = { ...now, ...wanted, version: 1 };
      this.write(next);
      this.stamp = this.stat();
      this.current = next;
      this.trouble = null;
      return true;
    } finally {
      unlock();
    }
  }

  /**
   * Removes the admin password. Without a file, a proxy that is running may
   * still have one in memory: a file without servers makes it forget that one
   * and write its servers again (get). False when none was in the file.
   */
  forgetPassword(): boolean {
    if (this.update((now) => (now.adminPassword ? { adminPassword: undefined } : null))) return true;
    const unlock = this.lock();
    try {
      if (!this.read()) this.write({ version: 1 });
      return false;
    } finally {
      unlock();
    }
  }

  private write(next: Saved): void {
    const temp = `${this.file}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    try {
      const fd = fs.openSync(temp, "wx", 0o600);
      try {
        fs.writeSync(fd, `${JSON.stringify(next, null, 2)}\n`);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(temp, this.file);
    } catch (e) {
      fs.rmSync(temp, { force: true });
      throw writeProblem(this.dataDir, e);
    }
  }

  /**
   * One writer at a time. The lock is held for a few milliseconds and says
   * since when, by the writer's own clock: the file server's may be another.
   * One that is older than that, or stays empty while we wait, was left behind
   * by a crash.
   */
  private lock(): () => void {
    const file = `${this.file}.lock`;
    const mine = JSON.stringify({ at: Date.now(), by: crypto.randomUUID() });
    const holder = (): string | null => {
      try {
        return fs.readFileSync(file, "utf8");
      } catch {
        return null;
      }
    };
    const dropIf = (content: string) => {
      if (holder() === content) fs.rmSync(file, { force: true });
    };
    for (const until = Date.now() + LOCK_WAIT_MS; ; ) {
      try {
        const fd = fs.openSync(file, "wx", 0o600);
        try {
          fs.writeSync(fd, mine);
        } finally {
          fs.closeSync(fd);
        }
        return () => dropIf(mine);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw writeProblem(this.dataDir, e);
      }
      const held = holder();
      if (held === null) continue; // given back meanwhile
      const at = lockTime(held);
      const waited = Date.now() > until;
      if (at === null ? waited : Math.abs(Date.now() - at) > LOCK_STALE_MS) dropIf(held);
      else if (waited) throw new Error(`${file} is held by another process`);
      else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }

  /** Changes with every write, since each one puts a new file in place. */
  private stat(): string {
    try {
      const s = fs.statSync(this.file, { bigint: true });
      return `${s.ino} ${s.mtimeNs} ${s.size}`;
    } catch {
      return "none";
    }
  }

  /** What the file holds, or null when there is none. Throws when it can't be used. */
  private read(): Saved | null {
    let text: string;
    try {
      text = fs.readFileSync(this.file, "utf8");
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return null;
      throw new Error(`${this.file} can't be read (${code ?? (e as Error).message})`);
    }
    const unusable = (why: string) =>
      new Error(`${this.file} can't be used: ${why}. Restore it from a backup, or move it away to set up the proxy again.`);
    let raw: Partial<Settings> | null;
    try {
      raw = JSON.parse(text) as Partial<Settings> | null;
    } catch (e) {
      throw unusable((e as Error).message);
    }
    if (!raw || typeof raw !== "object" || raw.version !== 1) throw unusable("it was not written by this version");
    const { servers } = raw;
    if (servers !== undefined && (!servers || typeof servers !== "object" || Array.isArray(servers))) throw unusable('"servers" is not an object');
    if (raw.adminPassword !== undefined && typeof raw.adminPassword !== "string") throw unusable('"adminPassword" is not a text');
    try {
      validateProviders(servers ?? {});
    } catch (e) {
      throw unusable((e as Error).message);
    }
    return { version: 1, ...(servers ? { servers } : {}), ...(raw.adminPassword ? { adminPassword: raw.adminPassword } : {}) };
  }
}

/** Since when a lock is held, or null when it doesn't say (yet). */
function lockTime(content: string): number | null {
  try {
    const { at } = JSON.parse(content) as { at?: unknown };
    return typeof at === "number" ? at : null;
  } catch {
    return null;
  }
}
