// The two keys the proxy can't work without: VAULT_KEY seals the stored mail
// logins, SESSION_HMAC_KEY signs session tokens. A value in the environment
// wins. Without one, the key is read from DATA_DIR (`vault.key`,
// `session.key`), and created there at the very first start.
//
// A vault key is never created next to a database that exists: that database
// was sealed with another key, and a new one would only hide that it is lost.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { log } from "./log.js";

export const VAULT_KEY_FILE = "vault.key";
export const SESSION_KEY_FILE = "session.key";

/** The databases that hold values sealed with the vault key. */
const DATABASES = ["proxy.db", "gmail.sqlite3"];

export interface Keys {
  vaultKey: Buffer;
  sessionHmacKey: Buffer;
}

function decode(value: string, where: string): Buffer {
  const buf = Buffer.from(value.trim(), "base64");
  if (buf.length !== 32) throw new Error(`${where} must be base64 of 32 bytes (openssl rand -base64 32)`);
  return buf;
}

function readKeyFile(file: string): Buffer | null {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    throw new Error(`${file} can't be read (${code ?? (e as Error).message}). It must belong to the user the proxy runs as.`);
  }
  ownerOnly([file]);
  return decode(text, file);
}

/** Writes `text` to a new file only its owner can read. False when the file is there already. */
export function createPrivateFile(file: string, text: string, mode = 0o600): boolean {
  // Written next to its place and linked in, so a crash never leaves half a
  // key, and of two proxies starting together one wins.
  const temp = `${file}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    const fd = fs.openSync(temp, "wx", mode);
    try {
      fs.writeSync(fd, text);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.chmodSync(temp, mode);
    try {
      fs.linkSync(temp, file);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
      // A volume without hard links.
      try {
        fs.copyFileSync(temp, file, fs.constants.COPYFILE_EXCL);
      } catch (e2) {
        if ((e2 as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw e2;
      }
      fs.chmodSync(file, mode);
    }
    return true;
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

/**
 * Makes files readable and writable by their owner only (mode 0600), at every
 * start. Where the volume refuses (a mount without POSIX modes), one warning
 * names the files and the start goes on: the mode is a second line of defence
 * behind the data directory's own permissions.
 */
export function ownerOnly(files: string[]): void {
  const failed: string[] = [];
  let reason = "";
  for (const f of files) {
    try {
      fs.chmodSync(f, 0o600);
    } catch (e) {
      failed.push(f);
      reason ||= (e as NodeJS.ErrnoException).code ?? (e as Error).message;
    }
  }
  if (failed.length) {
    log.warn(
      { files: failed, reason },
      "could not make files readable by their owner only (mode 0600); starting anyway. Restrict access to DATA_DIR another way.",
    );
  }
}

/** What to do about a data folder the proxy can't write to. */
export function writeProblem(dir: string, e: unknown): Error {
  const code = (e as NodeJS.ErrnoException).code ?? (e as Error).message;
  return new Error(
    `can't write to ${dir} (${code}). The folder must belong to the user the proxy runs as; in the Docker image that is uid 100, gid 101 (chown -R 100:101 <folder>).`,
  );
}

function createKeyFile(dir: string, name: string): Buffer {
  const file = path.join(dir, name);
  try {
    createPrivateFile(file, `${crypto.randomBytes(32).toString("base64")}\n`);
  } catch (e) {
    throw writeProblem(dir, e);
  }
  // Read back: another start may have been first.
  const key = readKeyFile(file);
  if (!key) throw new Error(`${file} could not be created`);
  return key;
}

function existingDatabase(dir: string): string | undefined {
  return DATABASES.map((name) => path.join(dir, name)).find((file) => {
    try {
      return fs.statSync(file).size > 0;
    } catch {
      return false;
    }
  });
}

export function loadKeys(dataDir: string, env: Record<string, string | undefined> = process.env): Keys {
  const vaultKey = (): Buffer => {
    if (env.VAULT_KEY) return decode(env.VAULT_KEY, "VAULT_KEY");
    const kept = readKeyFile(path.join(dataDir, VAULT_KEY_FILE));
    if (kept) return kept;
    const database = existingDatabase(dataDir);
    if (database) {
      throw new Error(
        `${database} was sealed with a key that is missing: VAULT_KEY is not set and there is no ${VAULT_KEY_FILE} in ${dataDir}. ` +
          `Set VAULT_KEY to the key this data was made with, or restore ${VAULT_KEY_FILE} from your backup. ` +
          `If the key is lost, move ${DATABASES.join(" and ")} out of ${dataDir} to start over: everyone signs in again, no mail is lost. No key was created.`,
      );
    }
    return createKeyFile(dataDir, VAULT_KEY_FILE);
  };
  // A new session key only signs people out, so it may replace a lost one.
  const sessionKey = (): Buffer => {
    if (env.SESSION_HMAC_KEY) return decode(env.SESSION_HMAC_KEY, "SESSION_HMAC_KEY");
    const kept = readKeyFile(path.join(dataDir, SESSION_KEY_FILE));
    if (kept) return kept;
    const database = existingDatabase(dataDir);
    const made = createKeyFile(dataDir, SESSION_KEY_FILE);
    if (database) {
      log.warn(
        { file: path.join(dataDir, SESSION_KEY_FILE) },
        "SESSION_HMAC_KEY is not set and there was no session.key next to the database: a new key was made, and everyone who is signed in with a token has to sign in again. If you did set the key before, it no longer reaches the proxy.",
      );
    }
    return made;
  };
  return { vaultKey: vaultKey(), sessionHmacKey: sessionKey() };
}
