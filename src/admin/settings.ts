// What the proxy's own page saves: the mail servers and the admin password's
// hash, in DATA_DIR/settings.json, readable by the proxy's user only.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ProviderConfig } from "../util/config.js";
import { validateProviders } from "../auth/providers.js";
import { writeProblem } from "../util/keys.js";

export const SETTINGS_FILE = "settings.json";

export interface Settings {
  version: 1;
  /** scrypt, see admin/password.ts. */
  adminPassword?: string;
  servers: Record<string, ProviderConfig>;
}

export class SettingsFile {
  readonly file: string;
  private current: Settings;

  /** Reads the file; throws when it is there and can't be used, so nothing is overwritten. */
  constructor(private readonly dataDir: string) {
    this.file = path.join(dataDir, SETTINGS_FILE);
    this.current = this.read();
  }

  get(): Readonly<Settings> {
    return this.current;
  }

  /** Saves `change`; the settings stay as they were when that fails. */
  update(change: Partial<Omit<Settings, "version">>): void {
    const next: Settings = { ...this.current, ...change, version: 1 };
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
    this.current = next;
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
