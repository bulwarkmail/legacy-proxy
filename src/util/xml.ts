// A reader for the few elements the proxy needs from an XML answer: those of
// contact and calendar servers and autoconfig files. It goes through the text
// once, whatever the text holds.

export interface XmlElement {
  /** What the opening tag holds after the name. */
  attributes: string;
  /** Everything up to the next closing tag of that name, "" for `<name/>`. */
  content: string;
}

const NAME = (name: string) => `(?:[A-Za-z][\\w-]*:)?${name}`;

/**
 * The elements called `name`, with any namespace prefix, in the order of the
 * text. An element of the same name inside one belongs to its content, and an
 * opening tag that is never closed is passed over.
 */
export function* elements(xml: string, name: string, flags = "i"): Generator<XmlElement> {
  // After the last ">" there is no whole tag.
  const text = xml.slice(0, xml.lastIndexOf(">") + 1);
  const open = new RegExp(`<${NAME(name)}(?=[\\s/>])([^>]*)>`, `g${flags}`);
  const close = new RegExp(`</${NAME(name)}\\s*>`, `g${flags}`);
  let closed = true;
  for (let m = open.exec(text); m; m = open.exec(text)) {
    const attributes = m[1]!;
    if (attributes.endsWith("/")) {
      yield { attributes: attributes.slice(0, -1), content: "" };
      continue;
    }
    if (!closed) continue;
    close.lastIndex = open.lastIndex;
    const end = close.exec(text);
    // Without a closing tag from here on, later ones have none either.
    if (!end) {
      closed = false;
      continue;
    }
    yield { attributes, content: text.slice(open.lastIndex, end.index) };
    open.lastIndex = close.lastIndex;
  }
}

/** The first element called `name`, null when there is none. */
export function firstElement(xml: string, name: string): XmlElement | null {
  return elements(xml, name).next().value ?? null;
}

/** `xml` with each section from `start` to the next `end` replaced; one without an end stays. */
export function replaceSections(xml: string, start: string, end: string, replace: (inner: string) => string, rest: (text: string) => string): string {
  let out = "";
  let at = 0;
  for (;;) {
    const from = xml.indexOf(start, at);
    const to = from < 0 ? -1 : xml.indexOf(end, from + start.length);
    if (to < 0) return out + rest(xml.slice(at));
    out += rest(xml.slice(at, from)) + replace(xml.slice(from + start.length, to));
    at = to + end.length;
  }
}
