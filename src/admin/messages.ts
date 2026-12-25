// The texts of the page and of the admin API, one JSON file per language in
// web/messages. A new language is a new file there: `en.json` copied to its
// code and translated. A text a file lacks is shown in English.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** web/, next to both src/ and dist/. */
export const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../web");

export type Messages = Record<string, string>;
export type Params = Record<string, string | number | string[]>;

const catalogs = new Map<string, Messages>();
for (const file of fs.readdirSync(path.join(WEB_ROOT, "messages"))) {
  const m = /^([a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?)\.json$/.exec(file);
  if (m) catalogs.set(m[1]!.toLowerCase(), JSON.parse(fs.readFileSync(path.join(WEB_ROOT, "messages", file), "utf8")) as Messages);
}
const english = catalogs.get("en")!;

/** The best language there is a file for, from an Accept-Language header. */
export function pickLanguage(header: string | string[] | undefined): string {
  const wanted = String(header ?? "")
    .split(",")
    .slice(0, 20)
    .map((part, i) => {
      const [tag = "", ...rest] = part.trim().toLowerCase().split(";");
      const q = Number(/^\s*q=([\d.]+)/.exec(rest.join(";"))?.[1] ?? 1);
      return { tag: tag.trim(), q: Number.isFinite(q) ? q : 0, i };
    })
    .filter((w) => w.tag && w.q > 0)
    .sort((a, b) => b.q - a.q || a.i - b.i);
  for (const { tag } of wanted) {
    if (catalogs.has(tag)) return tag;
    const base = tag.split("-")[0]!;
    if (catalogs.has(base)) return base;
  }
  return "en";
}

export function catalog(language: string): Messages {
  return { ...english, ...catalogs.get(language) };
}

/** A text with its `{placeholders}` filled in; undefined when there is no such text. */
export function text(language: string, key: string, params: Params = {}): string | undefined {
  const template = catalogs.get(language)?.[key] ?? english[key];
  return template?.replace(/\{(\w+)\}/g, (whole, name: string) => {
    const v = params[name];
    return v === undefined ? whole : Array.isArray(v) ? v.join(", ") : String(v);
  });
}
