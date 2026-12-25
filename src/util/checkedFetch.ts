// fetch() for a DAV server typed on the page, over connections that check
// their address (util/allowedAddress.ts). Node's own fetch takes no lookup.
// Redirects are returned, not followed, which is what the DAV client asks for.

import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";
import { checkedConnection, checkedLookup } from "./allowedAddress.js";

const connection = { keepAlive: true, lookup: checkedLookup(), autoSelectFamily: true };
const agents = { "http:": new http.Agent(connection), "https:": new https.Agent(connection) };
const NO_BODY = new Set([204, 205, 304]);

export async function checkedFetch(url: string, init: RequestInit): Promise<Response> {
  const u = new URL(url);
  checkedConnection(u.hostname);
  const secure = u.protocol === "https:";
  if (!secure && u.protocol !== "http:") throw new Error("only http and https");
  const { signal } = init;
  const body = typeof init.body === "string" ? init.body : null;
  return new Promise((resolve, reject) => {
    let answer: http.IncomingMessage | null = null;
    const req = (secure ? https : http).request(
      u,
      {
        method: init.method ?? "GET",
        headers: { ...(init.headers as Record<string, string>), ...(body === null ? {} : { "Content-Length": String(Buffer.byteLength(body)) }) },
        agent: agents[secure ? "https:" : "http:"],
      },
      (res) => {
        answer = res;
        const status = res.statusCode ?? 0;
        const headers = new Headers();
        for (const [name, value] of Object.entries(res.headers)) {
          for (const v of Array.isArray(value) ? value : [value ?? ""]) headers.append(name, v);
        }
        if (NO_BODY.has(status)) res.resume();
        try {
          resolve(new Response(NO_BODY.has(status) ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>), { status, headers }));
        } catch (e) {
          res.destroy();
          reject(e);
        }
      },
    );
    // Covers the answer's body too: the caller reads it under the same deadline.
    const abort = () => {
      const reason = signal!.reason instanceof Error ? signal!.reason : new Error("aborted");
      answer?.destroy(reason);
      req.destroy(reason);
    };
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    req.on("close", () => signal?.removeEventListener("abort", abort));
    req.on("error", reject);
    req.end(body ?? undefined);
  });
}
