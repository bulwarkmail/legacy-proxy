// What the proxy's own page saves: the mail servers and the admin password's
// hash, in DATA_DIR/settings.json, readable by the proxy's user only.
//
// Others write the file too: the command that forgets the password, a second
// container on the same volume. So a change is made on what the file holds at
// that moment, under a lock, and a file that changed is read again.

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
export type SettingsChange = Partial<Omit<Settings, "version">>;

export class SettingsFile {
  readonly file: string;
  private current: Settings;
  private stamp: string;

  /** Reads the file; throws when it is there and can't be used, so nothing is overwritten. */
  constructor(private readonly dataDir: string) {
    this.file = path.join(dataDir, SETTINGS_FILE);
    if (fs.existsSync(this.file)) ownerOnly([this.file]);
    this.stamp = this.stat();
    this.current = this.read();
  }

  /** The settings as the file has them now. */
  get(): Readonly<Settings> {
    const stamp = this.stat();
    if (stamp !== this.stamp) {
      this.stamp = stamp;
      try {
        this.current = this.read();
      } catch (e) {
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
      const wanted = change(this.read());
      if (!wanted) return false;
      const next: Settings = { ...this.read(), ...wanted, version: 1 };
      this.write(next);
      this.stamp = this.stat();
      this.current = next;
      return true;
    } finally {
      unlock();
    }
  }

  private write(next: Settings): void {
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

  /** One writer at a time. Held for a few milliseconds, so one left behind by a crash is easy to tell. */
  private lock(): () => void {
    const file = `${this.file}.lock`;
    for (const until = Date.now() + LOCK_WAIT_MS; ; ) {
      try {
        fs.closeSync(fs.openSync(file, "wx", 0o600));
        return () => fs.rmSync(file, { force: true });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw writeProblem(this.dataDir, e);
      }
      try {
        if (Date.now() - fs.statSync(file).mtimeMs > LOCK_STALE_MS) fs.rmSync(file, { force: true });
      } catch {
        continue; // given back meanwhile
      }
      if (Date.now() > until) throw new Error(`${file} is held by another process`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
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

  private read(): Settings {
    let text: string;
    try {
      text = fs.readFileSync(this.file, "utf8");
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return { version: 1, servers: {} };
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
    const servers = raw.servers ?? {};
    if (typeof servers !== "object" || Array.isArray(servers)) throw unusable('"servers" is not an object');
    if (raw.adminPassword !== undefined && typeof raw.adminPassword !== "string") throw unusable('"adminPassword" is not a text');
    try {
      validateProviders(servers);
    } catch (e) {
      throw unusable((e as Error).message);
    }
    return { version: 1, servers, ...(raw.adminPassword ? { adminPassword: raw.adminPassword } : {}) };
  }
}
