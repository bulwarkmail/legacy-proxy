// The connection test: every service with one mailbox login, through the same
// clients the proxy uses for mail. Nothing is stored and no mail is sent.
// IMAP goes first. A password it refuses is not offered to the others: five
// failed logins at once are what gets an address banned at a mail server.

import { CalDavClient } from "../caldav/client.js";
import { CardDavClient, davOptions } from "../carddav/client.js";
import type { Credentials } from "../auth/credentials.js";
import type { ProviderService } from "../auth/providers.js";
import { isCredentialRefusal, openImap } from "../imap/client.js";
import { SieveClient } from "../sieve/client.js";
import { testSmtpSignIn } from "../smtp/submit.js";
import type { ProviderConfig } from "../util/config.js";
import { log } from "../util/log.js";
import { connectionProblem, Problem, serverSaid } from "./problems.js";
import { inTime, probe, type ProbeOptions } from "./probe.js";
import { SERVICES, toProvider, type NewMailServer, type ServiceSettings } from "./servers.js";

export const SIGN_IN_TIMEOUT_MS = 14_000;

export interface TestResult {
  service: ProviderService;
  status: "ok" | "failed" | "skipped";
  software?: string | null;
  problem?: Problem;
}

export interface TestInput {
  server: NewMailServer;
  username: string;
  password: string;
  services?: ProviderService[];
}

export async function testServer(input: TestInput, options: ProbeOptions & { signInTimeoutMs?: number } = {}): Promise<TestResult[]> {
  const wanted = SERVICES.filter((s) => input.server[s] && (!input.services || input.services.includes(s)));
  const provider = toProvider(input.server);
  const creds: Credentials = { mech: "PLAIN", username: input.username, password: input.password };
  const test = async (service: ProviderService): Promise<TestResult> => {
    const s = input.server[service]!;
    try {
      const { software } = await probe(service, s, options);
      const late = () => new Problem("timeout", { host: s.host, port: s.port });
      await inTime(signIn(service, s, provider, creds), options.signInTimeoutMs ?? SIGN_IN_TIMEOUT_MS, late);
      return { service, status: "ok", software };
    } catch (e) {
      const problem = connectionProblem(e, s.host, s.port);
      log.info({ service, host: s.host, port: s.port, code: problem.code }, "connection test failed");
      return { service, status: "failed", problem };
    }
  };
  const first = wanted.includes("imap") ? await test("imap") : null;
  const rest = wanted.filter((s) => s !== "imap");
  if (first?.problem?.code === "wrong_password") {
    return [first, ...rest.map((service): TestResult => ({ service, status: "skipped", problem: new Problem("sign_in_first") }))];
  }
  return [...(first ? [first] : []), ...(await Promise.all(rest.map(test)))];
}

async function signIn(service: ProviderService, s: ServiceSettings, provider: ProviderConfig, creds: Credentials): Promise<void> {
  switch (service) {
    case "imap": {
      try {
        const client = await openImap({ provider, creds });
        await client.logout().catch(() => client.close());
      } catch (e) {
        const err = e as { authenticationFailed?: boolean; responseText?: string };
        if (!err.authenticationFailed) throw e;
        const said = serverSaid(err.responseText, creds.password);
        throw new Problem(isCredentialRefusal(e) ? "wrong_password" : "try_later", {}, said);
      }
      return;
    }
    case "smtp":
      try {
        await testSmtpSignIn(provider, creds);
      } catch (e) {
        const err = e as { code?: string; responseCode?: number; response?: string };
        if (err.code !== "EAUTH") throw e;
        const temporary = !!err.responseCode && err.responseCode >= 400 && err.responseCode < 500;
        throw new Problem(temporary ? "try_later" : "login_refused", {}, serverSaid(err.response, creds.password));
      }
      return;
    case "sieve": {
      const client = new SieveClient({ ...provider.sieve!, creds, timeoutMs: SIGN_IN_TIMEOUT_MS });
      try {
        await client.connect();
        await client.logout();
      } catch (e) {
        const refused = /^AUTH failed: (.*)$/s.exec((e as Error).message);
        if (!refused) throw e;
        throw new Problem(/\(TRYLATER/i.test(refused[1]!) ? "try_later" : "login_refused", {}, serverSaid(refused[1], creds.password));
      }
      return;
    }
    default: {
      const options = davOptions(provider[service]!, creds);
      const client = service === "caldav" ? new CalDavClient(options) : new CardDavClient(options);
      const at = { host: s.host, path: s.path ?? "" };
      let found: boolean;
      try {
        found = await client.testSignIn();
      } catch (e) {
        const { status, outside } = e as { status?: number; outside?: string };
        if (outside) throw new Problem("moved", { host: s.host, to: outside.replace(/[^\w.:[\]-]/g, "") });
        // 403 is what Radicale, for one, answers for a path that is not the user's.
        if (status === 401) throw new Problem("login_refused");
        if (status === 429 || (status !== undefined && status >= 500)) throw new Problem("try_later");
        if (status !== undefined) throw new Problem("not_offered", at);
        throw e;
      }
      if (!found) throw new Problem("not_offered", at);
    }
  }
}
