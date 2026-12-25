// A role belongs to one folder of an account (RFC 8621 §2). What the server
// marks counts first, a well-known name only where system folders are kept.

import { expect, it } from "vitest";
import { assignRoles, type ListedFolder } from "../../src/mapping/mailboxRoles.js";

function folder(path: string, specialUse?: string, specialUseSource?: string): ListedFolder {
  const cut = path.lastIndexOf("/");
  return { path, name: path.slice(cut + 1), parentPath: cut >= 0 ? path.slice(0, cut) : "", specialUse, specialUseSource };
}

it("gives a role to the folder the server marks, not to others with such a name", () => {
  const roles = assignRoles([
    folder("INBOX", "\\Inbox", "name"),
    folder("Sent"),
    folder("Sent Items", "\\Sent", "extension"),
    folder("Backup/Trash", "\\Trash", "name"),
    folder("Trash"),
    folder("Customers/Archive", "\\Archive", "name"),
  ]);
  expect(Object.fromEntries(roles)).toEqual({ INBOX: "inbox", "Sent Items": "sent", Trash: "trash" });
});

it("knows system folders by name directly under INBOX", () => {
  const roles = assignRoles([folder("INBOX", "\\Inbox", "name"), folder("INBOX/Drafts"), folder("INBOX/Work/Drafts")]);
  expect(Object.fromEntries(roles)).toEqual({ INBOX: "inbox", "INBOX/Drafts": "drafts" });
});

it("takes system folders from further down when there are none above", () => {
  const roles = assignRoles([folder("INBOX", "\\Inbox", "name"), folder("Mail"), folder("Mail/Sent", "\\Sent", "name")]);
  expect(roles.get("Mail/Sent")).toBe("sent");
});

it("gives no role to a folder called constructor", () => {
  const roles = assignRoles([folder("INBOX", "\\Inbox", "name"), folder("constructor")]);
  expect(Object.fromEntries(roles)).toEqual({ INBOX: "inbox" });
});
