// Gmail stores one message in All Mail, Important, and every folder the user
// filed it in. A conversation should name one copy. Copies are the rows that
// share a thread id and an internal date. Several different messages can share
// that same second; they are collapsed only when every folder holds the same
// number of them, so a missing copy cannot drop a message or duplicate another.
// Two ordinary folders (the inbox and a label) need All Mail beside them for
// that: it holds each message once, so equal counts there mean the same
// messages. Trash and Spam are not in All Mail, so a row there is a different
// message.

export interface GmailCopy {
  threadId: string;
  internaldate: number;
  mailboxId: number;
  uidvalidity: number;
  uid: number;
  role: string | null;
  total: number;
}

export function threadCopyScore(role: string | null): number {
  if (role === "all" || role === "important") return 100;
  if (role === "inbox") return 0;
  if (role === "sent" || role === "drafts") return 1;
  if (role === "archive") return 2;
  if (role === "junk" || role === "trash") return 3;
  return 10;
}

export function pickThreadCopy<T extends { role: string | null; total: number; uid: number }>(copies: T[]): T {
  let best = copies[0]!;
  let bestScore = threadCopyScore(best.role);
  let bestTotal = best.total;
  for (let i = 1; i < copies.length; i++) {
    const candidate = copies[i]!;
    const score = threadCopyScore(candidate.role);
    const better =
      score < bestScore ||
      (score === bestScore && candidate.total < bestTotal) ||
      (score === bestScore && candidate.total === bestTotal && candidate.uid < best.uid);
    if (!better) continue;
    best = candidate;
    bestScore = score;
    bestTotal = candidate.total;
  }
  return best;
}

export function collapseGmailCopies<T extends GmailCopy>(rows: T[]): { members: T[]; aliases: T[] } {
  const groups = new Map<string, T[]>();
  const order: string[] = [];
  for (const row of rows) {
    const key = row.internaldate
      ? `${row.threadId}|${row.internaldate}`
      : `solo|${row.mailboxId}|${row.uid}`;
    if (!groups.has(key)) {
      groups.set(key, []);
      order.push(key);
    }
    groups.get(key)!.push(row);
  }

  const members: T[] = [];
  const aliases: T[] = [];
  for (const key of order) {
    const group = groups.get(key)!;
    const buckets = new Map<number, T[]>();
    for (const row of group) {
      const bucket = buckets.get(row.mailboxId) ?? [];
      bucket.push(row);
      buckets.set(row.mailboxId, bucket);
    }
    let width = 0;
    const realFolders = new Set<number>();
    let exclusive = false;
    let shared = false;
    let allMail = false;
    for (const bucket of buckets.values()) {
      bucket.sort((a, b) => a.uid - b.uid);
      if (bucket.length > width) width = bucket.length;
      const role = bucket[0]?.role ?? null;
      if (role === "trash" || role === "junk") exclusive = true;
      else shared = true;
      if (role === "all") allMail = true;
      if (role !== "all" && role !== "important") realFolders.add(bucket[0]!.mailboxId);
    }
    const aligned = [...buckets.values()].every((bucket) => bucket.length === width);
    // Two ordinary folders without All Mail are different messages. Trash
    // and Spam never collapse into All Mail or Important.
    if ((exclusive && shared) || (realFolders.size > 1 && !allMail) || !aligned) {
      members.push(...group);
      continue;
    }
    // All members come from one folder: the order of the messages can differ
    // between folders.
    const best = pickThreadCopy([...buckets.values()].map((bucket) => bucket[0]!)).mailboxId;
    for (const [mailboxId, bucket] of buckets) (mailboxId === best ? members : aliases).push(...bucket);
  }
  return { members, aliases };
}
