// A JMAP client for the proxy, as much of one as the Sieve tests need.

export interface Proxy {
  url: string;
  token: string;
  accountId: string;
}

export async function login(url: string, username: string, password: string, provider: string): Promise<Proxy> {
  const res = await fetch(`${url}/api/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password, provider }),
  });
  if (!res.ok) throw new Error(`login ${username} at ${url}: ${res.status} ${await res.text()}`);
  const { token, accountId } = (await res.json()) as { token: string; accountId: string };
  return { url, token, accountId };
}

// Proxies from before RFC 9661 refuse a request naming its capability.
const using = (method: string) => [
  "urn:ietf:params:jmap:core",
  "urn:ietf:params:jmap:mail",
  "urn:ietf:params:jmap:vacationresponse",
  ...(method.startsWith("SieveScript/") ? ["urn:ietf:params:jmap:sieve"] : []),
];

/** One method call; throws on a method error, so a test reads only the answer it expects. */
export async function call<T = Record<string, unknown>>(p: Proxy, name: string, args: Record<string, unknown>): Promise<T> {
  const res = await fetch(`${p.url}/jmap`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${p.token}` },
    body: JSON.stringify({ using: using(name), methodCalls: [[name, { accountId: p.accountId, ...args }, "c"]] }),
  });
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status} ${await res.text()}`);
  const body = (await res.json()) as { methodResponses: [string, T, string][] };
  const [answer, value] = body.methodResponses[0]!;
  if (answer === "error") throw new Error(`${name}: ${JSON.stringify(value)}`);
  return value;
}

export async function upload(p: Proxy, text: string): Promise<string> {
  const res = await fetch(`${p.url}/jmap/upload/${p.accountId}`, {
    method: "POST",
    headers: { "content-type": "application/sieve", authorization: `Bearer ${p.token}` },
    body: text,
  });
  if (!res.ok) throw new Error(`upload: ${res.status} ${await res.text()}`);
  return ((await res.json()) as { blobId: string }).blobId;
}

export interface Vacation {
  isEnabled: boolean;
  subject?: string | null;
  textBody?: string | null;
}

export async function getVacation(p: Proxy): Promise<Vacation> {
  const r = await call<{ list: Vacation[] }>(p, "VacationResponse/get", { ids: ["singleton"] });
  return r.list[0]!;
}

export async function setVacation(p: Proxy, patch: Partial<Vacation>): Promise<void> {
  const r = await call<{ notUpdated?: Record<string, unknown> }>(p, "VacationResponse/set", {
    update: { singleton: patch },
  });
  if (r.notUpdated) throw new Error(`VacationResponse/set: ${JSON.stringify(r.notUpdated)}`);
}

export interface Script {
  id: string;
  name: string;
  isActive: boolean;
  blobId: string;
}

export async function scripts(p: Proxy): Promise<Script[]> {
  return (await call<{ list: Script[] }>(p, "SieveScript/get", { ids: null })).list;
}
