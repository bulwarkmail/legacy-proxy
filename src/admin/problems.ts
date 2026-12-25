// What went wrong while talking to a mail server, as a code the page and the
// admin API have a text and a fix for (`problem.<code>`, `fix.<code>` in
// web/messages).

import { ADDRESS_BLOCKED } from "../util/allowedAddress.js";
import type { Params } from "./messages.js";

export type ProblemCode =
  | "dns"
  | "refused"
  | "timeout"
  | "tls_name"
  | "tls_untrusted"
  | "tls_expired"
  | "tls_wrong_mode"
  | "tls_failed"
  | "starttls_missing"
  | "wrong_service"
  | "wrong_password"
  | "login_refused"
  | "login_not_offered"
  | "try_later"
  | "not_offered"
  | "moved"
  | "address_blocked"
  | "sign_in_first"
  | "failed";

export class Problem extends Error {
  override name = "Problem";
  constructor(
    readonly code: ProblemCode,
    readonly params: Params = {},
    /** What the mail server said, already cleaned. */
    readonly serverText: string | null = null,
  ) {
    super(code);
  }
}

const UNTRUSTED = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_UNTRUSTED",
  "INVALID_CA",
]);

/** The host names a certificate is valid for, at most ten. */
export function certificateNames(subjectAltName: unknown): string[] {
  return String(subjectAltName ?? "")
    .split(/,\s*/)
    .map((n) => /^(?:DNS|IP Address):(.+)$/.exec(n)?.[1]?.replace(/^"|"$/g, "") ?? "")
    .filter((n) => /^[\w.*:-]{1,253}$/.test(n))
    .slice(0, 10);
}

/** The problem behind an error of a connection to `host`:`port`. */
export function connectionProblem(e: unknown, host: string, port: number): Problem {
  if (e instanceof Problem) return e;
  // fetch hides the reason in `cause`.
  let err = e as { code?: unknown; cause?: unknown; cert?: { subjectaltname?: unknown }; message?: unknown } | null;
  for (let i = 0; i < 4 && err && typeof err.code !== "string" && err.cause; i++) err = err.cause as typeof err;
  const code = typeof err?.code === "string" ? err.code : "";
  const at = { host, port };
  if (code === ADDRESS_BLOCKED) return new Problem("address_blocked", { host });
  if (code === "ENOTFOUND" || code === "EAI_AGAIN" || code === "EAI_NONAME" || code === "ENODATA") return new Problem("dns", { host });
  if (code === "ECONNREFUSED") return new Problem("refused", at);
  if (code === "ETIMEDOUT" || code === "EHOSTUNREACH" || code === "ENETUNREACH" || code === "UND_ERR_CONNECT_TIMEOUT") return new Problem("timeout", at);
  if (code === "ERR_TLS_CERT_ALTNAME_INVALID") return new Problem("tls_name", { host, names: certificateNames(err?.cert?.subjectaltname) });
  if (code === "CERT_HAS_EXPIRED") return new Problem("tls_expired", { host });
  if (UNTRUSTED.has(code)) return new Problem("tls_untrusted", { host });
  // The server spoke first, in clear, where a TLS handshake was expected.
  if (/WRONG_VERSION_NUMBER|PACKET_LENGTH_TOO_LONG|UNEXPECTED_MESSAGE|HTTP_REQUEST/.test(code)) return new Problem("tls_wrong_mode", at);
  if (/^(ERR_SSL|ERR_TLS|EPROTO|CERT_)/.test(code)) return new Problem("tls_failed", at);
  return new Problem("failed", at);
}

/** What a mail server said, as one short line of plain text without `secrets`. */
export function serverSaid(raw: unknown, ...secrets: (string | undefined)[]): string | null {
  if (typeof raw !== "string") return null;
  let s = raw.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]+/g, " ").replace(/\s+/g, " ").trim();
  for (const secret of secrets) {
    if (!secret) continue;
    for (const form of [secret, Buffer.from(secret).toString("base64")]) s = s.split(form).join("***");
  }
  return s ? s.slice(0, 200) : null;
}
