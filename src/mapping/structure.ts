// Translate IMAP BODYSTRUCTURE (as parsed by imapflow) into the RFC 8621
// EmailBodyPart shape, and pick textBody/htmlBody/attachments per §4.1.4.

export interface EmailBodyPart {
  partId: string | null;
  blobId: string | null;
  size: number;
  headers: { name: string; value: string }[];
  name: string | null;
  type: string;
  charset: string | null;
  disposition: string | null;
  cid: string | null;
  language: string[] | null;
  location: string | null;
  // Content-Transfer-Encoding ("quoted-printable", "base64", "7bit", ...)
  // - kept on the part for decoders that fetch raw bytes via BODY[partId].
  encoding: string | null;
  subParts: EmailBodyPart[] | null;
}

interface ImapflowPart {
  part?: string;
  type?: string;
  parameters?: Record<string, string>;
  id?: string | null;
  description?: string | null;
  encoding?: string | null;
  size?: number;
  disposition?: string | null;
  dispositionParameters?: Record<string, string> | null;
  language?: string[] | null;
  location?: string | null;
  childNodes?: ImapflowPart[] | null;
}

function paramName(parameters: Record<string, string> | undefined, dispParams: Record<string, string> | null | undefined): string | null {
  if (dispParams?.filename) return dispParams.filename;
  if (parameters?.name) return parameters.name;
  return null;
}

// RFC 8621 §4.1.4: a part's size is that of its data after transfer
// decoding - the file the client downloads. BODYSTRUCTURE gives the encoded
// size, which for base64 is a third larger: a 43 KB PDF showed as 58 KB.
//
// IMAP only says the decoded size through BINARY.SIZE, a FETCH per part, so
// base64 is worked out instead. RFC 2045 lines are 76 characters and CRLF
// separates them, so the body holds ceil((size + 2) / 78) lines; what is left
// after their line breaks decodes 4 characters to 3 bytes. The padding isn't
// known from the size alone, so this can be up to 2 bytes over; lines of
// another length make it a little further off, still far closer than the
// encoded size. 7bit/8bit/binary are already their decoded size;
// quoted-printable can't be told without the data and stays as it is.
export function decodedSize(size: number, encoding: string | null | undefined): number {
  if (encoding?.toLowerCase() !== "base64" || size <= 0) return size;
  const lines = Math.ceil((size + 2) / 78);
  const chars = Math.max(0, size - 2 * (lines - 1));
  return Math.floor(chars / 4) * 3;
}

export function structureToBodyParts(
  root: ImapflowPart,
  blobIdFor: (partId: string | null) => string | null,
): EmailBodyPart {
  function walk(p: ImapflowPart, fallbackPartId: string | null): EmailBodyPart {
    const isMulti = (p.type ?? "").toLowerCase().startsWith("multipart/");
    // imapflow omits `.part` for single-part messages; IMAP convention is "1".
    const partId = p.part ?? fallbackPartId ?? null;
    // An attached email (message/rfc822) has childNodes too, the parts of that
    // email; here it is one part.
    const children = isMulti
      ? (p.childNodes ?? []).map((child, i) => walk(child, partId ? `${partId}.${i + 1}` : `${i + 1}`))
      : null;
    return {
      partId: isMulti ? null : partId,
      blobId: isMulti ? null : blobIdFor(partId),
      size: decodedSize(p.size ?? 0, p.encoding),
      headers: [],
      name: paramName(p.parameters, p.dispositionParameters ?? null),
      type: (p.type ?? "application/octet-stream").toLowerCase(),
      charset: p.parameters?.charset?.toLowerCase() ?? null,
      disposition: p.disposition ? p.disposition.toLowerCase() : null,
      cid: p.id ? p.id.replace(/^<|>$/g, "") : null,
      language: p.language && p.language.length ? p.language : null,
      location: p.location ?? null,
      encoding: p.encoding ? p.encoding.toLowerCase() : null,
      subParts: children,
    };
  }
  return walk(root, (root.type ?? "").toLowerCase().startsWith("multipart/") ? null : "1");
}

export interface SelectedBodies {
  textBody: EmailBodyPart[];
  htmlBody: EmailBodyPart[];
  attachments: EmailBodyPart[];
  hasAttachment: boolean;
}

// Selects by RFC 8621 §4.1.4: a text/plain or text/html part is body text
// unless it is marked as an attachment, or has a file name and isn't the first
// part of its multipart. Everything else is an attachment. In an alternative
// the name says nothing: each part is a version of the text.
export function selectBodies(root: EmailBodyPart): SelectedBodies {
  const textBody: EmailBodyPart[] = [];
  const htmlBody: EmailBodyPart[] = [];
  const attachments: EmailBodyPart[] = [];

  function walk(node: EmailBodyPart, multipartType: string | null, index: number): void {
    const ct = node.type;
    if (node.subParts === null) {
      const isBody =
        (ct === "text/plain" || ct === "text/html") &&
        node.disposition !== "attachment" &&
        (index === 0 || node.name === null || multipartType === "alternative");
      if (!isBody) attachments.push(node);
      else if (ct === "text/plain") textBody.push(node);
      else htmlBody.push(node);
      return;
    }
    const sub = ct.replace(/^multipart\//, "");
    if (sub === "alternative") {
      const plain = node.subParts.find((p) => p.type === "text/plain") ?? null;
      const html = node.subParts.find((p) => p.type === "text/html") ?? null;
      if (plain) walk(plain, sub, 0);
      if (html) walk(html, sub, 0);
      node.subParts.forEach((child, i) => {
        if (child !== plain && child !== html) walk(child, sub, i);
      });
      return;
    }
    node.subParts.forEach((child, i) => walk(child, sub, i));
  }

  walk(root, null, 0);
  return {
    textBody,
    htmlBody,
    attachments,
    hasAttachment: attachments.length > 0,
  };
}
