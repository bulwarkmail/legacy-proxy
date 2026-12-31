// The proxy's setup and admin page. One screen at a time in #app; every text
// comes from messages/<language>.json, every value goes in as text, never as
// HTML.

const app = document.getElementById("app");
const announcer = document.getElementById("announce");
const SERVICES = ["imap", "smtp", "sieve", "carddav", "caldav"];
const OPTIONAL = new Set(["sieve", "carddav", "caldav"]);
const DAV = new Set(["carddav", "caldav"]);
const USUAL = {
  imap: { tls: 993, starttls: 143, none: 143 },
  smtp: { tls: 465, starttls: 587, none: 587 },
  sieve: { tls: 4190, starttls: 4190, none: 4190 },
  carddav: { tls: 443, none: 80 },
  caldav: { tls: 443, none: 80 },
};

let messages = {};
let csrf = null;

// -- small helpers -----------------------------------------------------------

function t(key, params = {}) {
  return (messages[key] ?? key).replace(/\{(\w+)\}/g, (whole, name) => (name in params ? String(params[name]) : whole));
}

/** An element: h("p", { class: "muted", onclick }, "text", child). */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (name.startsWith("on")) el.addEventListener(name.slice(2), value);
    else if (["value", "checked", "disabled"].includes(name)) el[name] = value;
    else el.setAttribute(name, value === true ? "" : value);
  }
  el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

const ICONS = {
  ok: ["M12 12m-9 0a9 9 0 1 0 18 0a9 9 0 1 0 -18 0", "M9 12l2 2l4 -4"],
  failed: ["M12 12m-9 0a9 9 0 1 0 18 0a9 9 0 1 0 -18 0", "M12 8v4", "M12 16h.01"],
  warning: ["M12 9v4", "M10.4 3.6l-8.1 13.5a1.9 1.9 0 0 0 1.6 2.9h16.2a1.9 1.9 0 0 0 1.6 -2.9l-8.1 -13.5a1.9 1.9 0 0 0 -3.2 0z", "M12 16h.01"],
  skipped: ["M12 12m-9 0a9 9 0 1 0 18 0a9 9 0 1 0 -18 0", "M9 12h6"],
  busy: ["M12 3a9 9 0 1 0 9 9"],
};
function icon(kind) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", `icon ${kind}`);
  svg.setAttribute("aria-hidden", "true");
  for (const d of ICONS[kind]) {
    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

const notice = (kind, ...children) => h("div", { class: "notice", role: kind === "failed" ? "alert" : undefined }, icon(kind), h("div", {}, ...children));
let clickProblem = null;
/** The click handler `act`; a request it makes that fails is said on the screen the click was made on. */
const clicked = (act) => async (e) => {
  const screen = app.querySelector(".screen");
  const inForm = e.currentTarget.closest("form");
  clickProblem?.remove();
  try {
    await act(e);
  } catch (err) {
    if (!(err instanceof ApiError)) throw err;
    if (!screen.isConnected) return;
    if (inForm) return inForm.show(err.message);
    clickProblem = notice("failed", err.message);
    screen.prepend(clickProblem);
    clickProblem.scrollIntoView({ block: "nearest" });
  }
};
const button = (label, act, kind = "") => h("button", { type: "button", class: `button ${kind}`, onclick: clicked(act) }, label);
const submit = (label) => h("button", { type: "submit", class: "button primary" }, label);
const link = (label, act, about) => h("button", { type: "button", class: "link", onclick: clicked(act), "aria-label": about ? `${label}: ${about}` : undefined }, label);
const announce = (text) => {
  announcer.textContent = "";
  requestAnimationFrame(() => (announcer.textContent = text));
};

let ids = 0;
/** A labelled field; `.control` is the input or select, `.fail(text)` shows a problem under it. */
function field(label, control, hint) {
  const id = `f${++ids}`;
  control.id = id;
  const error = h("p", { class: "error-text", id: `${id}-error`, hidden: true });
  const described = hint ? `${id}-hint` : "";
  if (described) control.setAttribute("aria-describedby", described);
  const el = h("div", {}, h("label", { for: id }, label), control, hint ? h("p", { class: "hint", id: described }, hint) : null, error);
  el.control = control;
  el.fail = (text) => {
    error.textContent = text ?? "";
    error.hidden = !text;
    if (text) control.setAttribute("aria-invalid", "true");
    else control.removeAttribute("aria-invalid");
    control.setAttribute("aria-describedby", [described, text ? error.id : ""].filter(Boolean).join(" "));
  };
  control.addEventListener("input", () => el.fail(null));
  return el;
}
const input = (props) => h("input", { type: "text", autocapitalize: "none", autocorrect: "off", spellcheck: "false", ...props });

/** A form that shows what went wrong above its buttons and can't be sent twice. */
function form(run, ...children) {
  const problem = h("div", { hidden: true });
  const el = h("form", {
    class: "stack",
    novalidate: true,
    onsubmit: async (e) => {
      e.preventDefault();
      problem.hidden = true;
      problem.replaceChildren();
      await busy(el, async () => {
        try {
          await run();
        } catch (err) {
          if (!(err instanceof ApiError)) throw err;
          el.show(err.message);
        }
      });
    },
  });
  el.show = (text) => {
    problem.replaceChildren(notice("failed", text));
    problem.hidden = false;
  };
  const actions = children.pop();
  el.append(...children.filter(Boolean), problem, actions);
  return el;
}

/** Runs `work` with every control of `el` off, and gives the focus back after. */
async function busy(el, work) {
  const focused = document.activeElement;
  const controls = [...el.querySelectorAll("button, input, select")].filter((c) => !c.disabled);
  for (const c of controls) c.disabled = true;
  try {
    return await work();
  } finally {
    for (const c of controls) c.disabled = false;
    if (focused?.isConnected && document.activeElement === document.body) focused.focus();
  }
}

// -- the proxy ---------------------------------------------------------------

class ApiError extends Error {
  constructor(status, error) {
    super(error?.message ?? t("ui.unreachable"));
    this.status = status;
    this.code = error?.code ?? "unreachable";
    this.fields = error?.fields ?? [];
  }
}

async function call(method, path, body, confirmation) {
  let res;
  let data = null;
  try {
    res = await fetch(`api/${path}`, {
      method,
      credentials: "same-origin",
      headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(csrf ? { "X-CSRF-Token": csrf } : {}), ...(confirmation ? { "X-Confirmation": confirmation } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (res.status !== 204) data = await res.json();
  } catch {
    throw new ApiError(0, null);
  }
  if (res.ok) return data;
  const error = new ApiError(res.status, data?.error);
  if (error.code === "signed_out") {
    csrf = null;
    await start(error.message);
  }
  throw error;
}

const CANCELLED = Symbol("cancelled");
/**
 * A request that may need the admin password again; CANCELLED when it was not
 * given. The proof for it stays in this page, where no other script sees it.
 */
async function withPassword(method, path, body) {
  try {
    return await call(method, path, body);
  } catch (e) {
    if (e.code !== "confirm_password") throw e;
    const confirmation = await askPassword();
    return confirmation ? call(method, path, body, confirmation) : CANCELLED;
  }
}

// -- screens -----------------------------------------------------------------

function show(title, { step, end, lead } = {}, ...children) {
  const heading = h("h2", { tabindex: "-1" }, title);
  const steps = ["password", "server", "test"];
  app.replaceChildren(
    h("header", {}, h("div", { class: "head" }, h("img", { src: "logo.svg", alt: "" }), h("h1", {}, t("ui.title")), end ? h("div", { class: "end" }, end) : null),
      step === undefined ? null : h("ol", { class: "steps" }, steps.map((s, i) => h("li", { class: i < step ? "past" : "", "aria-current": i === step ? "step" : undefined }, t(`ui.step.${s}`))))),
    h("div", { class: "screen stack" }, title ? h("div", {}, heading, lead ? h("p", { class: "muted" }, lead) : null) : null, ...children.filter(Boolean)),
  );
  document.title = title ? `${title} - ${t("ui.title")}` : t("ui.title");
  window.scrollTo(0, 0);
  const first = app.querySelector("[autofocus]");
  (first ?? heading).focus();
}

/** Behind a reverse proxy TRUST_PROXY doesn't name, others' wrong tries count for this browser too. */
const sharedAddress = (session) => (session.sharedAddress ? notice("warning", t("ui.shared_address")) : null);

/** Plain HTTP to another machine: anyone on the way reads what is typed. */
const plainHttp = () =>
  location.protocol === "http:" && !/^(localhost|.*\.localhost|127\.[\d.]+|\[::1\])$/.test(location.hostname) ? notice("warning", t("ui.plain_http")) : null;

async function start(problem) {
  const session = await call("GET", "session");
  csrf = session.csrf ?? null;
  if (session.state === "code") return codeScreen(session, problem);
  if (session.state === "password") return passwordScreen();
  if (session.state === "sign_in") return signInScreen(session, problem);
  return home(true);
}

/** The settings, or the first mail server's setup while there is none. */
async function home(first = false) {
  const overview = await call("GET", "overview");
  if (first && !overview.configured && overview.servers.editable) return findScreen({ first: true, overview });
  return overviewScreen(overview);
}

function codeScreen(session, problem) {
  const code = field(t("ui.code.label"), input({ autocomplete: "off", autofocus: true, placeholder: "XXXX-XXXX-XXXX" }));
  code.classList.add("code");
  const el = form(
    async () => {
      if (!code.control.value.trim()) return code.fail(t("field.required"));
      ({ csrf } = await call("POST", "code", { code: code.control.value }));
      passwordScreen();
    },
    plainHttp(),
    sharedAddress(session),
    code,
    h("div", { class: "actions" }, submit(t("ui.code.continue"))),
  );
  show(t("ui.code.title"), { lead: t("ui.code.body") }, el);
  if (problem) el.show(problem);
}

function newPasswordFields() {
  const next = field(t("ui.password.new"), input({ type: "password", autocomplete: "new-password" }), t("ui.password.hint"));
  const repeat = field(t("ui.password.repeat"), input({ type: "password", autocomplete: "new-password" }));
  return {
    next,
    repeat,
    /** The password, or null after saying what is wrong. */
    read() {
      if ([...next.control.value].length < 10) return next.fail(t("error.password_short")), next.control.focus(), null;
      if (next.control.value !== repeat.control.value) return repeat.fail(t("ui.password.mismatch")), repeat.control.focus(), null;
      return next.control.value;
    },
  };
}

function passwordScreen() {
  const fields = newPasswordFields();
  fields.next.control.setAttribute("autofocus", "");
  show(
    t("ui.password.title"),
    { step: 0, lead: t("ui.password.body") },
    form(
      async () => {
        const password = fields.read();
        if (password === null) return;
        ({ csrf } = await call("POST", "password", { password }));
        await home(true);
      },
      plainHttp(),
      fields.next,
      fields.repeat,
      h("div", { class: "actions" }, submit(t("ui.next"))),
    ),
  );
}

function signInScreen(session, problem) {
  const password = field(t("ui.sign_in.label"), input({ type: "password", autocomplete: "current-password", autofocus: true }));
  // Shown once the address is held: the code from the log opens it.
  const code = field(t("ui.sign_in.log_code"), input({ autocomplete: "off", placeholder: "XXXX-XXXX-XXXX" }));
  code.classList.add("code");
  code.hidden = true;
  const el = form(
    async () => {
      if (!password.control.value) return password.fail(t("field.required"));
      try {
        ({ csrf } = await call("POST", "sign-in", { password: password.control.value, ...(code.control.value.trim() ? { code: code.control.value } : {}) }));
      } catch (e) {
        if (e.code === "held") code.hidden = false;
        throw e;
      }
      await home(true);
    },
    plainHttp(),
    sharedAddress(session),
    password,
    code,
    h("details", {}, h("summary", {}, t("ui.sign_in.forgot")), h("p", { class: "muted" }, t("ui.sign_in.forgot_body")),
      h("p", { class: "code muted" }, h("code", {}, "docker compose exec legacy-proxy node dist/admin/reset-password.js && docker compose restart legacy-proxy"))),
    h("div", { class: "actions" }, submit(t("ui.sign_in.button"))),
  );
  show(t("ui.sign_in.title"), {}, el);
  if (problem) el.show(problem);
}

/** A dialog; resolves with what `run` returned, or null when it was left. */
function dialog(title, build) {
  return new Promise((resolve) => {
    const id = `d${++ids}`;
    const box = h("dialog", { "aria-labelledby": id });
    let result = null;
    const done = (value) => {
      result = value;
      box.close();
    };
    box.addEventListener("close", () => {
      box.remove();
      resolve(result);
    });
    box.append(h("div", { class: "stack" }, h("h2", { id }, title), build(done)));
    document.body.append(box);
    box.showModal();
  });
}

const askPassword = () =>
  dialog(t("ui.confirm.title"), (done) => {
    const password = field(t("ui.sign_in.label"), input({ type: "password", autocomplete: "current-password", autofocus: true }));
    return form(
      async () => {
        if (!password.control.value) return password.fail(t("field.required"));
        done((await call("POST", "confirm", { password: password.control.value })).confirmation);
      },
      password,
      h("div", { class: "actions" }, button(t("ui.cancel"), () => done(null)), submit(t("ui.confirm.button"))),
    );
  });

// -- a mail server's settings ------------------------------------------------

/**
 * What is being set up. `first`: in the first setup, with its steps.
 * `id`: the saved server that is changed. `server`: the settings as typed.
 */
function findScreen(flow) {
  const query = field(t("ui.find.label"), input({ autocomplete: "email", autofocus: true, placeholder: t("ui.find.placeholder"), value: flow.query ?? "" }));
  const find = submit(t("ui.find.button"));
  const others = flow.overview.list;
  const taken = others.some((s) => s.domains.length === 0);
  const el = form(
    async () => {
      const typed = query.control.value.trim();
      if (!typed) return query.fail(t("field.required"));
      find.textContent = t("ui.find.busy");
      announce(t("ui.find.busy"));
      try {
        const found = await withPassword("POST", "suggest", { query: typed });
        if (found === CANCELLED) return;
        settingsScreen({ ...flow, query: typed, suggestion: found, server: found.server, open: found.found ? [] : ["imap", "smtp"], username: typed.includes("@") ? typed : "" });
      } catch (e) {
        if (!e.fields?.length) throw e;
        query.fail(e.fields[0].message);
      } finally {
        find.textContent = t("ui.find.button");
      }
    },
    query,
    h("div", { class: "actions" }, flow.first ? null : button(t("ui.cancel"), () => home()), find),
  );
  const empty = (service, security) => ({ host: "", port: USUAL[service][security], security, login: "address" });
  show(
    t("ui.find.title"),
    { step: flow.first ? 1 : undefined },
    el,
    link(t("ui.find.manual"), () =>
      settingsScreen({ ...flow, suggestion: null, open: ["imap", "smtp"], domainsNeeded: taken, server: { domains: [], imap: empty("imap", "tls"), smtp: empty("smtp", "tls"), sieve: null, carddav: null, caldav: null } }),
    ),
  );
}

const summary = (s) => t("ui.settings.summary", { host: s.host, port: s.port, security: t(`ui.security.${s.security}`) });

/** One service: its values on a line, its fields when it is being changed. */
function serviceRow(service, server, open) {
  let settings = server[service];
  const optional = OPTIONAL.has(service);
  const li = h("li", {});
  const fields = {};
  const draw = (focus) => {
    const name = t(`service.${service}`);
    const toggle = optional
      ? h("input", {
          type: "checkbox",
          checked: !!settings,
          onchange: (e) => {
            const security = service === "sieve" ? "starttls" : "tls";
            settings = e.target.checked ? (li.last ?? { host: server.imap.host, port: USUAL[service][security], security, login: server.imap.login }) : ((li.last = read()), null);
            open = e.target.checked;
            draw(open ? "host" : "toggle");
          },
        })
      : null;
    const shown = settings && open;
    li.replaceChildren(
      h("div", { class: "row" },
        h("div", { class: "grow" },
          toggle ? h("label", { class: "check name" }, toggle, h("span", {}, name)) : h("p", { class: "name" }, name),
          shown ? null : h("p", { class: `muted ${toggle ? "under-check" : ""}` }, settings ? summary(settings) : t("ui.settings.off"))),
        settings && !open ? link(t("ui.change"), () => ((open = true), draw("host")), name) : null),
      ...(shown ? [drawFields()] : []),
    );
    if (focus === "host") fields.host.control.focus();
    if (focus === "toggle") toggle.focus();
  };
  const drawFields = () => {
    fields.host = field(t("ui.settings.server"), input({ value: settings.host, inputmode: "url", autocomplete: "off" }));
    fields.port = field(t("ui.settings.port"), input({ value: settings.port || "", inputmode: "numeric", autocomplete: "off" }));
    const kinds = DAV.has(service) ? ["tls", "none"] : ["tls", "starttls", "none"];
    const select = h("select", {}, kinds.map((k) => h("option", { value: k }, t(`ui.security.${k}`))));
    select.value = settings.security;
    fields.security = field(t("ui.settings.security"), select);
    const clear = h("div", { class: "wide", hidden: settings.security !== "none" }, notice("warning", t("ui.settings.no_encryption")));
    let before = settings.security;
    select.addEventListener("change", () => {
      // The usual port follows the encryption until someone typed another one.
      if (Number(fields.port.control.value) === USUAL[service][before] || !fields.port.control.value) fields.port.control.value = USUAL[service][select.value];
      before = select.value;
      clear.hidden = select.value !== "none";
    });
    const path = DAV.has(service) ? field(t("ui.settings.path"), input({ value: settings.path ?? `/.well-known/${service}`, autocomplete: "off" })) : null;
    if (path) path.classList.add("wide");
    fields.path = path;
    fields.invitations = service === "caldav" ? field(t("ui.settings.invitations"), h("select", {}, ["auto", "proxy", "server"].map((k) => h("option", { value: k }, t(`ui.settings.invitations_${k}`))))) : null;
    if (fields.invitations) {
      fields.invitations.classList.add("wide");
      fields.invitations.control.value = settings.invitations ?? "auto";
    }
    fields.sharing = DAV.has(service) ? field(t("ui.settings.sharing"), h("select", {}, ["auto", "owncloud", "off"].map((k) => h("option", { value: k }, t(`ui.settings.sharing_${k}`))))) : null;
    if (fields.sharing) {
      fields.sharing.classList.add("wide");
      fields.sharing.control.value = settings.sharing ?? "auto";
    }
    return h("div", { class: "fields" }, fields.host, fields.port, fields.security, path, fields.invitations, fields.sharing, clear);
  };
  const read = () => {
    if (!settings || !open) return settings;
    const port = fields.port.control.value.trim();
    return {
      ...settings,
      host: fields.host.control.value.trim(),
      port: /^\d+$/.test(port) ? Number(port) : null,
      security: fields.security.control.value,
      ...(fields.path ? { path: fields.path.control.value.trim() } : {}),
      ...(fields.invitations ? { invitations: fields.invitations.control.value } : {}),
      ...(fields.sharing ? { sharing: fields.sharing.control.value } : {}),
    };
  };
  draw();
  li.read = read;
  li.fail = (name, message) => {
    settings = read();
    if (!open) (open = true), draw();
    (fields[name] ?? fields.host).fail(message);
    return (fields[name] ?? fields.host).control;
  };
  return li;
}

function settingsScreen(flow, fieldProblems = []) {
  const { server, suggestion } = flow;
  const rows = Object.fromEntries(SERVICES.map((s) => [s, serviceRow(s, server, (flow.open ?? []).includes(s))]));

  const others = flow.overview.list.filter((s) => s.id !== flow.id);
  const everyoneTaken = others.some((s) => s.domains.length === 0);
  const only = everyoneTaken || server.domains.length > 0;
  const domains = field(t("ui.settings.domains"), input({ value: server.domains.join(", "), autocomplete: "off", placeholder: "example.com" }), t("ui.settings.domains_hint"));
  const group = `who${++ids}`;
  const everyone = h("input", { type: "radio", name: group, checked: !only, disabled: everyoneTaken });
  const some = h("input", { type: "radio", name: group, checked: only });
  const sync = () => (domains.hidden = !some.checked);
  everyone.addEventListener("change", sync);
  some.addEventListener("change", sync);
  sync();
  const login = field(t("ui.settings.login"), h("select", {}, h("option", { value: "address" }, t("ui.settings.login_address")), h("option", { value: "name" }, t("ui.settings.login_name"))));
  login.control.value = server.imap.login ?? "address";
  const more = h("details", { open: everyoneTaken && !server.domains.length }, h("summary", {}, t("ui.settings.more")),
    h("div", { class: "stack" },
      h("fieldset", { class: "stack" }, h("legend", {}, t("ui.settings.who")),
        h("label", { class: "check" }, everyone, h("span", {}, t("ui.settings.everyone"))),
        h("label", { class: "check" }, some, h("span", {}, t("ui.settings.only_domains"))),
        domains),
      login));

  const read = () => {
    const name = login.control.value;
    const touched = name !== (server.imap.login ?? "address");
    return {
      domains: some.checked ? domains.control.value.split(/[\s,;]+/).filter(Boolean) : [],
      ...Object.fromEntries(SERVICES.map((s) => {
        const v = rows[s].read();
        return [s, v && (touched ? { ...v, login: name } : v)];
      })),
    };
  };
  const mark = (problems) => {
    let first = null;
    for (const p of problems) {
      const [service, name] = p.field.split(".");
      if (rows[service]) {
        const control = rows[service].fail(name, p.message);
        first ??= control;
      }
      else if (p.field === "domains") {
        more.open = true;
        domains.fail(p.message);
        first ??= domains.control;
      }
    }
    first?.focus();
  };

  /** What the proxy would say, for the fields that can be judged here. */
  const missing = (s) => [
    ...SERVICES.filter((name) => s[name]).flatMap((name) => [
      ...(s[name].host ? [] : [{ field: `${name}.host`, message: t("field.required") }]),
      ...(s[name].port >= 1 && s[name].port <= 65535 ? [] : [{ field: `${name}.port`, message: t("field.port") }]),
    ]),
    ...(some.checked && !s.domains.length ? [{ field: "domains", message: t("field.required") }] : []),
  ];
  const el = form(
    async () => {
      const next = read();
      const problems = missing(next);
      if (problems.length) return void setTimeout(() => mark(problems));
      testScreen({ ...flow, server: next, results: null });
    },
    suggestion ? foundNotice(suggestion, flow.query) : null,
    h("ul", { class: "rows" }, SERVICES.map((s) => rows[s])),
    more,
    h("div", { class: "actions" },
      flow.id ? button(t("ui.cancel"), () => home()) : button(t("ui.back"), () => findScreen(flow)),
      submit(t("ui.next"))),
  );
  show(t("ui.settings.title"), { step: flow.first ? 1 : undefined }, el);
  if (fieldProblems.length) mark(fieldProblems);
}

function foundNotice(s, query) {
  const host = s.server.imap.host;
  const main = !s.found
    ? notice("warning", t("ui.not_found", { query }))
    : s.notes.some((n) => n.code === "microsoft_no_password")
      ? null
      : notice("ok", s.software ? t("ui.found", { software: s.software, host }) : t("ui.found_plain", { host }));
  return h("div", { class: "stack" }, main, ...s.notes.map((n) => notice("warning", n.message)));
}

// -- the test ----------------------------------------------------------------

function resultRow(service, result) {
  const kind = !result ? "busy" : result.reachable || result.status === "ok" ? "ok" : result.status === "skipped" ? "skipped" : "failed";
  return h("li", { class: "row" }, icon(kind),
    h("div", { class: "grow" },
      h("p", { class: "name" }, t(`service.${service}`)),
      ...(!result ? [h("p", { class: "muted" }, t("ui.test.busy"))]
        : kind === "ok" ? [h("p", { class: "muted" }, t("ui.test.works"))]
        : [h("p", { class: "muted" }, result.message),
          result.fix ? h("p", { class: "muted" }, result.fix) : null,
          result.serverText ? h("p", { class: "muted" }, t("ui.test.said", { text: result.serverText })) : null].filter(Boolean))));
}

/** The test with a mailbox, then saving. Without `save` only the test. */
function testScreen(flow) {
  const { server } = flow;
  const wanted = SERVICES.filter((s) => server[s]);
  const username = field(t("ui.test.username"), input({ value: flow.username ?? "", autocomplete: "off", inputmode: "email" }));
  const password = field(t("ui.test.password"), input({ type: "password", autocomplete: "off" }));
  (flow.username ? password : username).control.setAttribute("autofocus", "");
  const results = h("ul", { class: "rows", hidden: true });
  const verdict = h("div", { hidden: true });
  const test = h("button", { type: "submit", class: "button" }, t("ui.test.button"));
  const savable = !flow.onlyTest;
  // Said before saving: a login is never sent to a server it wasn't made for.
  const signsOut = h("div", { hidden: true });
  if (savable && flow.id) {
    call("POST", `servers/${encodeURIComponent(flow.id)}/preview`, server).then(
      ({ signedOut }) => {
        if (!signedOut) return;
        signsOut.replaceChildren(notice("warning", t("ui.test.signs_out", { count: signedOut })));
        signsOut.hidden = false;
      },
      // Whatever is wrong with the settings is said when they are saved.
      () => {},
    );
  }
  const save = savable ? button(t("ui.save_anyway"), () => run(saveServer)) : null;

  const invalid = (e) => {
    const own = e.fields.filter((f) => f.field === "username" || f.field === "password");
    for (const f of own) (f.field === "username" ? username : password).fail(f.message);
    const rest = e.fields.filter((f) => !own.includes(f));
    if (rest.length && savable) settingsScreen({ ...flow, username: username.control.value }, rest);
    else if (!own.length) throw e;
  };
  const el = form(
    async () => {
      flow.username = username.control.value.trim();
      if (!flow.username) return username.fail(t("field.required"));
      if (!password.control.value) return password.fail(t("field.required"));
      const seen = {};
      const draw = () => results.replaceChildren(...wanted.map((s) => resultRow(s, seen[s])));
      verdict.hidden = true;
      results.hidden = false;
      draw();
      test.textContent = t("ui.test.busy");
      announce(t("ui.test.busy"));
      const ask = async (service) => {
        const answer = await withPassword("POST", "test", { server, username: flow.username, password: password.control.value, services: [service] });
        if (answer === CANCELLED) return false;
        seen[service] = answer.results[0];
        draw();
        return true;
      };
      try {
        // IMAP first: a wrong password is tried once, not five times.
        if (!(await ask("imap"))) return void (results.hidden = true);
        const rest = wanted.filter((s) => s !== "imap");
        if (seen.imap.code === "wrong_password") for (const s of rest) seen[s] = { status: "skipped", message: t("problem.sign_in_first") };
        else await Promise.all(rest.map(ask));
        draw();
        const ok = wanted.every((s) => seen[s].status === "ok");
        const said = t(ok ? "ui.test.all_ok" : "ui.test.some_failed");
        verdict.replaceChildren(notice(ok ? "ok" : "warning", said));
        verdict.hidden = false;
        announce(said);
        if (save) {
          save.textContent = t(ok ? "ui.save" : "ui.save_anyway");
          save.classList.toggle("primary", ok);
          test.classList.toggle("primary", false);
          if (ok) setTimeout(() => save.focus());
        }
      } catch (e) {
        results.hidden = !Object.keys(seen).length;
        for (const s of wanted) seen[s] ??= { status: "skipped", message: e.message };
        draw();
        if (!e.fields?.length) throw e;
        invalid(e);
      } finally {
        test.textContent = t("ui.test.again");
      }
    },
    plainHttp(),
    username,
    password,
    h("div", {}, test),
    results,
    verdict,
    signsOut,
    h("div", { class: "actions" }, flow.onlyTest ? button(t("ui.back"), () => home()) : button(t("ui.back"), () => settingsScreen({ ...flow, username: username.control.value })), save),
  );
  const saveServer = async () => {
    const saved = flow.id ? await withPassword("PUT", `servers/${encodeURIComponent(flow.id)}`, server) : await withPassword("POST", "servers", server);
    if (saved === CANCELLED) return;
    if (flow.first) return doneScreen(flow.overview);
    await home();
  };
  const run = (work) =>
    busy(el, async () => {
      try {
        await work();
      } catch (e) {
        if (!(e instanceof ApiError)) throw e;
        if (e.fields.length) settingsScreen({ ...flow, username: username.control.value }, e.fields);
        else el.show(e.message);
      }
    });
  show(t("ui.test.title"), { step: flow.first ? 2 : undefined, lead: t("ui.test.body") }, el);
}

// -- after the setup ---------------------------------------------------------

function addressBlock(overview) {
  const address = overview.publicUrl.value ?? location.origin;
  const box = input({ value: address, readonly: true, "aria-label": t("ui.address.title"), onfocus: (e) => e.target.select() });
  const copy = button(t("ui.copy"), async () => {
    try {
      await navigator.clipboard.writeText(address);
      copy.textContent = t("ui.copied");
      announce(t("ui.copied"));
      setTimeout(() => (copy.textContent = t("ui.copy")), 2000);
    } catch {
      // Not allowed over plain HTTP: marked, so Ctrl+C works.
      box.focus();
    }
  });
  return [h("div", { class: "with-button" }, box, copy), address.startsWith("http:") && !overview.together ? notice("warning", t("ui.done.http")) : null];
}

function doneScreen(overview) {
  show(t("ui.done.title"), { lead: t("ui.done.body") }, ...addressBlock(overview), h("p", { class: "muted" }, t("ui.done.sign_in")), h("div", { class: "actions" }, button(t("ui.done.manage"), () => home())));
}

function serverRow(server, overview, state) {
  const name = server.domains.length ? server.domains.join(", ") : t("ui.servers.everyone");
  const kind = !state ? "busy" : state.services.every((s) => s.reachable) ? "ok" : "failed";
  const broken = state?.services.filter((s) => !s.reachable) ?? [];
  const flow = { overview, server, id: server.id, open: [] };
  return h("li", { class: "row" }, icon(kind),
    h("div", { class: "grow" },
      h("p", { class: "name" }, server.imap.host),
      h("p", { class: "muted" }, name),
      ...(!state ? [h("p", { class: "muted" }, t("ui.servers.checking"))]
        : broken.length ? broken.map((s) => h("p", { class: "muted" }, `${t(`service.${s.service}`)}: ${s.message} ${s.fix ?? ""}`))
        : [h("p", { class: "muted" }, t("ui.servers.reachable"))]),
      h("div", { class: "server-actions" },
        link(t("ui.servers.test"), () => testScreen({ ...flow, onlyTest: true }), server.imap.host),
        ...(overview.servers.editable ? [
          link(t("ui.change"), () => settingsScreen(flow), server.imap.host),
          link(t("ui.remove"), () => removeServer(server, overview), server.imap.host)] : []))));
}

async function removeServer(server, overview) {
  const everyone = overview.list.find((s) => s.id !== server.id && s.domains.length === 0);
  const gone = await dialog(t("ui.servers.remove_title", { host: server.imap.host }), (done) => {
    const el = form(
      async () => {
        if ((await withPassword("DELETE", `servers/${encodeURIComponent(server.id)}`)) !== CANCELLED) done(true);
      },
      h("p", { class: "muted" }, t("ui.servers.remove_body", { count: server.accounts })),
      server.domains.length && everyone ? notice("warning", t("ui.servers.remove_everyone", { domains: server.domains.join(", "), host: everyone.imap.host })) : null,
      h("div", { class: "actions" }, button(t("ui.cancel"), () => done(null)), h("button", { type: "submit", class: "button danger" }, t("ui.remove"))),
    );
    return el;
  });
  if (gone) await home();
}

function overviewScreen(overview) {
  const list = h("ul", { class: "rows" });
  const draw = (states) => list.replaceChildren(...overview.list.map((s) => serverRow(s, overview, states?.get(s.id))));
  draw();
  const status = h("div", { hidden: true });
  const section = (title, action, ...children) => h("section", { class: "section" }, h("div", { class: "section-head" }, h("h2", {}, title), action), ...children.flat().filter(Boolean));
  const environment = overview.environment;
  show(null, { end: link(t("ui.sign_out"), signOut) },
    h("div", {},
      section(t("ui.servers.title"), overview.servers.editable ? button(t("ui.servers.add"), () => findScreen({ overview })) : null,
        overview.servers.editable ? null : h("p", { class: "muted" }, t("ui.servers.from_file", { path: overview.servers.path })),
        overview.servers.problem ? notice("warning", t(`ui.servers.file_${overview.servers.problem}`)) : null,
        overview.list.length ? list : h("p", { class: "muted" }, t("ui.servers.none")),
        status),
      section(t("ui.address.title"), null, addressBlock(overview)),
      environment.length ? section(t("ui.environment.title"), null, h("dl", { class: "pairs" }, environment.map((e) => h("div", {}, h("dt", {}, e.name), h("dd", {}, e.value))))) : null,
      section(t("ui.step.password"), button(t("ui.password.change"), changePasswordScreen)),
      h("p", { class: "section muted" }, t("ui.version", { version: overview.version }))));
  if (!overview.list.length) return;
  call("POST", "check", {}).then(
    ({ servers }) => list.isConnected && draw(new Map(servers.map((s) => [s.id, s]))),
    (e) => {
      if (!list.isConnected) return;
      for (const i of list.querySelectorAll(".icon.busy")) i.replaceWith(icon("skipped"));
      status.replaceChildren(notice("failed", e.message));
      status.hidden = false;
    },
  );
}

async function signOut() {
  try {
    await call("POST", "sign-out", {});
  } catch (e) {
    if (e.code !== "signed_out") throw e;
  }
  csrf = null;
  await start();
}

function changePasswordScreen() {
  const current = field(t("ui.password.current"), input({ type: "password", autocomplete: "current-password", autofocus: true }));
  const fields = newPasswordFields();
  const el = form(
    async () => {
      if (!current.control.value) return current.fail(t("field.required"));
      const next = fields.read();
      if (next === null) return;
      ({ csrf } = await call("POST", "change-password", { current: current.control.value, next }));
      await home();
      announce(t("ui.password.changed"));
    },
    plainHttp(),
    current,
    fields.next,
    fields.repeat,
    h("div", { class: "actions" }, button(t("ui.cancel"), () => home()), submit(t("ui.save"))),
  );
  show(t("ui.password.change"), {}, el);
}

// -- start -------------------------------------------------------------------

try {
  const loaded = await call("GET", "messages");
  messages = loaded.messages;
  document.documentElement.lang = loaded.language;
  await start();
} catch (e) {
  app.replaceChildren(h("p", {}, messages["ui.unreachable"] ?? "The proxy doesn't answer. Check that it is running, then reload this page."));
  if (!(e instanceof ApiError)) throw e;
}
