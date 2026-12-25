const SPECIAL_USE: Record<string, string> = {
  "\\Inbox": "inbox",
  "\\Sent": "sent",
  "\\Drafts": "drafts",
  "\\Trash": "trash",
  "\\Junk": "junk",
  "\\Archive": "archive",
  "\\All": "all",
  "\\Flagged": "flagged",
  "\\Important": "important",
};

const NAME_HEURISTICS: Record<string, string> = {
  inbox: "inbox",
  sent: "sent",
  "sent items": "sent",
  "sent mail": "sent",
  drafts: "drafts",
  draft: "drafts",
  trash: "trash",
  bin: "trash",
  "deleted items": "trash",
  "deleted messages": "trash",
  junk: "junk",
  spam: "junk",
  archive: "archive",
  archives: "archive",
  "all mail": "all",
  starred: "flagged",
  important: "important",
};

export interface ListedFolder {
  path: string;
  name: string;
  parentPath?: string | null;
  /** The special use imapflow gave the folder, and whether the server marked it so or its name says so. */
  specialUse?: string | null;
  specialUseSource?: string | null;
}

/**
 * The role of each folder, by path. An account has a role once at most (RFC
 * 8621 §2): the folder the server marks for it comes first, then one with a
 * well-known name at the top level or directly under INBOX. Further down a
 * name says little ("Customers/Archive"), so it counts only when no system
 * folder was found above ("Mail/Sent").
 */
export function assignRoles(folders: ListedFolder[]): Map<string, string> {
  const roles = new Map<string, string>();
  const taken = new Set<string>();
  const give = (f: ListedFolder, role: string | undefined): void => {
    if (!role || taken.has(role) || roles.has(f.path)) return;
    roles.set(f.path, role);
    taken.add(role);
  };
  const special = (f: ListedFolder) => (f.specialUse ? SPECIAL_USE[f.specialUse] : undefined);
  const named = folders.filter((f) => f.specialUseSource === "name");
  const top = folders.filter((f) => !f.parentPath);
  const underInbox = folders.filter((f) => f.parentPath?.toUpperCase() === "INBOX");

  for (const f of top) if (f.path.toUpperCase() === "INBOX") give(f, "inbox");
  for (const f of folders) if (f.specialUseSource !== "name") give(f, special(f));
  for (const level of [top, underInbox]) {
    for (const f of level) if (f.specialUseSource === "name") give(f, special(f));
    for (const f of level) {
      const name = f.name.toLowerCase();
      // Object.hasOwn: a folder may be called "constructor".
      if (Object.hasOwn(NAME_HEURISTICS, name)) give(f, NAME_HEURISTICS[name]);
    }
  }
  if ([...taken].every((role) => role === "inbox")) for (const f of named) give(f, special(f));
  return roles;
}
