// The admin password of the proxy's own page, stored as an scrypt hash:
// `scrypt$<N>$<r>$<p>$<salt>$<hash>`, salt and hash in base64url.

import crypto from "node:crypto";

export const MIN_PASSWORD_LENGTH = 10;
export const MAX_PASSWORD_LENGTH = 1024;

// 32 MB and about a tenth of a second per try, one of the settings OWASP lists for scrypt.
const COST = { N: 2 ** 15, r: 8, p: 3 };
const KEY_LENGTH = 32;

function derive(password: string, salt: Buffer, cost: typeof COST, length: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const maxmem = 256 * cost.N * cost.r;
    crypto.scrypt(password.normalize("NFKC"), salt, length, { ...cost, maxmem }, (e, key) => (e ? reject(e) : resolve(key)));
  });
}

export async function hashPassword(password: string, cost: typeof COST = COST): Promise<string> {
  const salt = crypto.randomBytes(16);
  const key = await derive(password, salt, cost, KEY_LENGTH);
  return ["scrypt", cost.N, cost.r, cost.p, salt.toString("base64url"), key.toString("base64url")].join("$");
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, N, r, p, salt, hash] = stored.split("$");
  if (scheme !== "scrypt" || !salt || !hash) return false;
  const expected = Buffer.from(hash, "base64url");
  const cost = { N: Number(N), r: Number(r), p: Number(p) };
  if (!expected.length || !(cost.N > 1 && cost.N <= 2 ** 20 && cost.r > 0 && cost.r <= 32 && cost.p > 0 && cost.p <= 16)) return false;
  const key = await derive(password, Buffer.from(salt, "base64url"), cost, expected.length);
  return crypto.timingSafeEqual(key, expected);
}
