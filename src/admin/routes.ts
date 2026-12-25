// The proxy's own page under /proxy/ and the admin API under /api/admin/v1.
//
// The page: static files from web/ under a content policy that allows nothing
// but them, and its JSON routes under /proxy/api, which need a session cookie
// (admin/access.ts). The admin API: the same functions for Bulwark's server
// and the installer, with a token instead of a cookie. Neither gets CORS
// headers (util/cors.ts).

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { addressKey, LoginLimiter } from "../auth/loginLimit.js";
import { createPrivateFile, writeProblem } from "../util/keys.js";
import { log } from "../util/log.js";
import { forwardedHttps } from "../util/publicUrl.js";
import { MIN_API_TOKEN, passwordProblem, secretSetting, tokenMatches, type Access, type Failed, type Session, type SignInResult } from "./access.js";
import { catalog, pickLanguage, text, WEB_ROOT } from "./messages.js";
import { AdminService, ApiError, errorAnswer, problemAnswer, testAnswer, VERSION } from "./service.js";

export const PAGE = "/proxy";
export const API = "/api/admin/v1";
const COOKIE = "bulwark_proxy";
/** Lets a browser that signed in before have a count of wrong passwords of its own (admin/access.ts). */
const DEVICE_COOKIE = "bulwark_proxy_known";
const DEVICE_AGE_S = 365 * 24 * 60 * 60;
const BODY_LIMIT = 64 * 1024;

const FILES: Record<string, string> = {
  "index.html": "text/html; charset=utf-8",
  "app.js": "text/javascript; charset=utf-8",
  "style.css": "text/css; charset=utf-8",
  "logo.svg": "image/svg+xml",
};

const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "connect-src 'self'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ");

function secure(reply: FastifyReply): void {
  reply.headers({
    "Content-Security-Policy": CSP,
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Cache-Control": "no-store",
  });
}

const languageOf = (req: FastifyRequest) => pickLanguage(req.headers["accept-language"]);

/** Every error of these routes in the contract's shape, without anything of an unexpected one. */
function answerErrors(scope: FastifyInstance): void {
  scope.setErrorHandler((err, req, reply) => {
    const { statusCode: status = 500, message } = err as { statusCode?: number; message: string };
    const e =
      err instanceof ApiError
        ? err
        : status === 413
          ? new ApiError(413, "too_large")
          : status === 415
            ? new ApiError(415, "unsupported_media_type")
            : status >= 400 && status < 500
              ? new ApiError(400, "bad_request")
              : new ApiError(500, "failed");
    if (e.status >= 500 && !(err instanceof ApiError)) log.error({ err: message }, "admin request failed");
    if (e.extra.retryAfterSec) reply.header("Retry-After", String(e.extra.retryAfterSec));
    return reply.code(e.status).send(errorAnswer(languageOf(req), e));
  });
  scope.setNotFoundHandler((req, reply) => reply.code(404).send(errorAnswer(languageOf(req), new ApiError(404, "not_found"))));
}

function bodyOf(req: FastifyRequest): Record<string, unknown> {
  if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) throw new ApiError(415, "unsupported_media_type");
  const { body } = req;
  if (!body || typeof body !== "object" || Array.isArray(body) || Buffer.isBuffer(body)) throw new ApiError(400, "bad_request");
  return body as Record<string, unknown>;
}

/** The functions both have, behind whatever hook the scope checks its callers with. */
function serverRoutes(scope: FastifyInstance, service: AdminService): void {
  type WithId = { Params: { id: string } };
  scope.get("/servers", async () => ({ servers: service.servers() }));
  scope.post("/suggest", async (req) => {
    const language = languageOf(req);
    const found = await service.suggest(bodyOf(req).query);
    return { ...found, notes: found.notes.map((n) => ({ ...n, message: text(language, `note.${n.code}`, n.params) ?? n.code })) };
  });
  scope.post("/test", async (req) => testAnswer(languageOf(req), await service.test(bodyOf(req))));
  scope.post("/check", async (req) => {
    bodyOf(req);
    const language = languageOf(req);
    const servers = await service.check();
    return {
      servers: servers.map(({ id, services }) => ({
        id,
        services: services.map((s) => ({
          service: s.service,
          reachable: !s.problem,
          ...(s.problem ? problemAnswer(language, s.service, s.problem) : {}),
        })),
      })),
    };
  });
  scope.post("/servers", async (req, reply) => reply.code(201).send(await service.create(bodyOf(req))));
  scope.put<WithId>("/servers/:id", async (req) => service.replace(req.params.id, bodyOf(req)));
  scope.post<WithId>("/servers/:id/preview", async (req) => service.preview(req.params.id, bodyOf(req)));
  scope.delete<WithId>("/servers/:id", async (req, reply) => {
    service.remove(req.params.id);
    return reply.code(204).send();
  });
}

export async function registerPage(app: FastifyInstance, deps: { access: Access; service: AdminService; together: boolean; sharedAddress: (req: FastifyRequest) => boolean }): Promise<void> {
  const { access, service } = deps;
  const files = new Map(Object.keys(FILES).map((name) => [name, fs.readFileSync(path.join(WEB_ROOT, name))]));
  const cookie = (req: FastifyRequest, name: string) =>
    (req.headers.cookie ?? "")
      .split(";")
      .map((c) => c.trim())
      .find((c) => c.startsWith(`${name}=`))
      ?.slice(name.length + 1);
  const token = (req: FastifyRequest) => cookie(req, COOKIE);
  // Fastify sends one Set-Cookie line per call.
  const setCookie = (req: FastifyRequest, reply: FastifyReply, name: string, value: string, maxAge?: number) =>
    reply.header(
      "Set-Cookie",
      `${name}=${value}; Path=${PAGE}; HttpOnly; SameSite=Strict${forwardedHttps(req.headers) ? "; Secure" : ""}${maxAge === undefined ? "" : `; Max-Age=${maxAge}`}`,
    );
  /** Answers a code or password that was let in with a session, and any other with why not. */
  const enter = (req: FastifyRequest, reply: FastifyReply, result: SignInResult, wrong: string, held?: string) => {
    if (!result.ok) throw refusal(result, wrong, held);
    setCookie(req, reply, COOKIE, result.token);
    if (result.device) setCookie(req, reply, DEVICE_COOKIE, result.device, DEVICE_AGE_S);
    return stateOf(result.session);
  };
  const stateOf = (session: Session | null) => ({
    state: session ? (session.kind === "setup" ? "password" : "ready") : access.hasPassword ? "sign_in" : "code",
    ...(session ? { csrf: session.csrf } : {}),
  });

  await app.register(
    async (scope) => {
      scope.addHook("onRequest", async (_req, reply) => secure(reply));
      answerErrors(scope);
      scope.get("", async (_req, reply) => reply.redirect(`${PAGE}/`));
      for (const [name, body] of files) {
        scope.get(name === "index.html" ? "/" : `/${name}`, { prefixTrailingSlash: "slash" }, async (req, reply) => {
          reply.type(FILES[name]!);
          if (name !== "index.html") return reply.send(body);
          const language = languageOf(req);
          return reply.header("Vary", "Accept-Language").send(body.toString("utf8").replace('lang="en"', `lang="${language}"`));
        });
      }

      await scope.register(
        async (api) => {
          answerErrors(api);
          api.addHook("onRequest", async (req) => {
            if (req.method === "GET") return;
            // Browsers name the site a request comes from; only this page's own count.
            const site = req.headers["sec-fetch-site"];
            if (site !== undefined && site !== "same-origin") throw new ApiError(403, "other_site");
          });
          api.get("/session", async (req) => ({ ...stateOf(access.session(token(req))), ...(deps.sharedAddress(req) ? { sharedAddress: true } : {}) }));
          api.get("/messages", async (req, reply) => {
            reply.header("Vary", "Accept-Language");
            return { language: languageOf(req), messages: catalog(languageOf(req)) };
          });
          api.post("/code", { bodyLimit: BODY_LIMIT }, async (req, reply) => {
            const { code } = bodyOf(req);
            if (typeof code !== "string") throw new ApiError(400, "bad_request");
            return enter(req, reply, await access.enterCode(req.ip, code), "wrong_code", "held_setup");
          });
          api.post("/sign-in", { bodyLimit: BODY_LIMIT }, async (req, reply) => {
            const { password, code } = bodyOf(req);
            if (typeof password !== "string") throw new ApiError(400, "bad_request");
            const result = await access.signIn(req.ip, password, { device: cookie(req, DEVICE_COOKIE), code });
            return enter(req, reply, result, "wrong_admin_password", "held");
          });

          // Everything below needs a session and its second token.
          await api.register(async (inside) => {
            inside.decorateRequest("adminSession", null);
            const sessionOf = (req: FastifyRequest) => (req as unknown as { adminSession: Session }).adminSession;
            inside.addHook("onRequest", async (req) => {
              const session = access.session(token(req));
              if (!session) throw new ApiError(401, "signed_out");
              if (req.method !== "GET" && !access.csrfMatches(session, req.headers["x-csrf-token"])) throw new ApiError(403, "other_site");
              (req as unknown as { adminSession: Session }).adminSession = session;
            });
            inside.post("/sign-out", { bodyLimit: BODY_LIMIT }, async (req, reply) => {
              access.close(token(req));
              setCookie(req, reply, COOKIE, "", 0);
              return reply.code(204).send();
            });
            inside.post("/password", { bodyLimit: BODY_LIMIT }, async (req, reply) => {
              const { password } = bodyOf(req);
              if (sessionOf(req).kind !== "setup") throw new ApiError(403, "signed_out");
              assertPassword(password);
              return enter(req, reply, await access.setFirstPassword(password), "failed");
            });

            await inside.register(async (admin) => {
              admin.addHook("onRequest", async (req) => {
                const session = sessionOf(req);
                if (session.kind !== "admin") throw new ApiError(401, "signed_out");
                if (req.method === "GET") return;
                const route = (req.routeOptions.url ?? "").slice(`${PAGE}/api`.length);
                const proof = req.headers["x-confirmation"];
                // Asking what a change would do changes nothing.
                const allowed =
                  route === "/servers" || route === "/servers/:id"
                    ? access.mayChange(session, proof)
                    : route === "/test" || route === "/suggest"
                      ? access.mayTest(session, proof)
                      : true;
                if (!allowed) throw new ApiError(403, "confirm_password");
              });
              admin.get("/overview", async () => ({
                ...service.state(access.hasPassword),
                list: service.servers(),
                environment: service.environment(),
                // Bulwark has the API's token: both run behind one address.
                together: deps.together,
              }));
              admin.post("/confirm", { bodyLimit: BODY_LIMIT }, async (req) => {
                const { password } = bodyOf(req);
                if (typeof password !== "string") throw new ApiError(400, "bad_request");
                const result = await access.confirm(sessionOf(req), password);
                if (!result.ok) throw refusal(result, "wrong_admin_password");
                return { confirmation: result.confirmation };
              });
              admin.post("/change-password", { bodyLimit: BODY_LIMIT }, async (req, reply) => {
                const { current, next } = bodyOf(req);
                if (typeof current !== "string") throw new ApiError(400, "bad_request");
                assertPassword(next);
                return enter(req, reply, await access.changePassword(sessionOf(req), current, next), "wrong_admin_password");
              });
              serverRoutes(limited(admin), service);
            });
          });
        },
        { prefix: "/api" },
      );
    },
    { prefix: PAGE },
  );
  // Someone who opens the bare address looks for this page.
  app.get("/", async (_req, reply) => reply.header("Cache-Control", "no-store").redirect(`${PAGE}/`));
}

/** `scope` with the body limit of these routes on everything registered through it. */
function limited(scope: FastifyInstance): FastifyInstance {
  scope.addHook("onRoute", (route) => {
    route.bodyLimit = BODY_LIMIT;
  });
  return scope;
}

function assertPassword(password: unknown): asserts password is string {
  const problem = passwordProblem(password);
  if (problem) throw new ApiError(422, `password_${problem}`);
}

function refusal(result: Failed, wrong: string, held = "too_many_requests"): ApiError {
  if ("status" in result) return new ApiError(result.status, held, { retryAfterSec: result.retryAfterSec });
  return result.reason === "wrong" ? new ApiError(401, wrong) : new ApiError(409, "already_set_up");
}

/**
 * The token of the admin API: ADMIN_API_TOKEN, or the content of
 * ADMIN_API_TOKEN_FILE, which is written with a new one when it isn't there.
 * Null when neither is set: the API is off. The file is readable for other
 * users, because the container it is shared with runs as one.
 */
export function apiToken(env: Record<string, string | undefined> = process.env): string | null {
  const file = env.ADMIN_API_TOKEN ? undefined : env.ADMIN_API_TOKEN_FILE;
  if (file && !fs.existsSync(file)) {
    try {
      createPrivateFile(file, `${crypto.randomBytes(32).toString("base64url")}\n`, 0o644);
    } catch (e) {
      throw new Error(`ADMIN_API_TOKEN_FILE: ${writeProblem(path.dirname(file), e).message}`);
    }
  }
  const token = secretSetting("ADMIN_API_TOKEN", env);
  if (!token) {
    if (file) throw new Error(`ADMIN_API_TOKEN_FILE: ${file} is empty. Delete it and a new token is made at the next start.`);
    return null;
  }
  if (token.length < MIN_API_TOKEN) throw new Error(`the token for the admin API needs at least ${MIN_API_TOKEN} characters (ADMIN_API_TOKEN, ADMIN_API_TOKEN_FILE)`);
  return token;
}

export async function registerApi(app: FastifyInstance, deps: { token: string | null; service: AdminService; hasPassword: () => boolean }): Promise<void> {
  const { token, service } = deps;
  const wrongTokens = new LoginLimiter();
  await app.register(
    async (api) => {
      answerErrors(api);
      api.addHook("onRequest", async (req, reply) => {
        reply.headers({ "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
        if (!token) throw new ApiError(404, "not_found");
        const given = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1]?.trim();
        if (given && tokenMatches(given, token)) return;
        const held = wrongTokens.noteFailedLookup(addressKey(req.ip));
        if (held && !held.ok) throw new ApiError(429, "too_many_requests", { retryAfterSec: held.retryAfterSec });
        throw new ApiError(401, "unauthorized");
      });
      limited(api);
      api.get("/state", async () => service.state(deps.hasPassword()));
      serverRoutes(api, service);
    },
    { prefix: API },
  );
}

export { VERSION };
