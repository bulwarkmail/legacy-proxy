// A plain text of an HTML message, for where only text can be sent.

const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  auml: "ä", ouml: "ö", uuml: "ü", Auml: "Ä", Ouml: "Ö", Uuml: "Ü", szlig: "ß",
  aacute: "á", eacute: "é", iacute: "í", oacute: "ó", uacute: "ú", Eacute: "É", ntilde: "ñ",
  agrave: "à", egrave: "è", ugrave: "ù", acirc: "â", ecirc: "ê", icirc: "î", ocirc: "ô", ucirc: "û", ccedil: "ç",
  aring: "å", aelig: "æ", oslash: "ø", Aring: "Å", AElig: "Æ", Oslash: "Ø",
  ndash: "\u2013", mdash: "\u2014", hellip: "\u2026", bull: "\u2022", euro: "\u20ac",
  lsquo: "\u2018", rsquo: "\u2019", sbquo: "\u201a", ldquo: "\u201c", rdquo: "\u201d", bdquo: "\u201e", laquo: "«", raquo: "»",
};

function decodeEntity(whole: string, name: string): string {
  if (name[0] !== "#") return Object.hasOwn(NAMED, name) ? NAMED[name]! : whole;
  const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
  if (!(code <= 0x10ffff)) return whole;
  return code < 32 || code === 160 ? " " : String.fromCodePoint(code);
}

/** The text of `html`, with its paragraphs, line breaks and list items on lines of their own. */
export function htmlToText(html: string): string {
  return html
    .replace(/<!--[\s\S]*?(?:-->|$)/g, "")
    .replace(/<(style|script|title)\b[\s\S]*?(?:<\/\1\b[^<>]*>|$)/gi, "")
    .replace(/\s+/g, " ")
    // Where a block starts or ends there is one line break, however many meet there.
    .replace(/<li\b[^<>]*>/gi, "\r- ")
    .replace(/<\/?(?:div|li|tr|ul|ol|table)\b[^<>]*>/gi, "\r")
    .replace(/ ?(?:\r ?)+/g, "\n")
    .replace(/<br\b[^<>]*>/gi, "\n")
    .replace(/<\/?(?:p|h[1-6]|blockquote)\b[^<>]*>/gi, "\n\n")
    .replace(/<[/!?a-z][^<>]*>/gi, "")
    .replace(/&(#\d{1,7}|#x[\da-f]{1,6}|[a-z]{2,8});/gi, decodeEntity)
    .split("\n")
    .map((line) => line.trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
