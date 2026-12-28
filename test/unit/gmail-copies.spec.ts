import { expect, it } from "vitest";
import { collapseGmailCopies, pickThreadCopy } from "../../src/jmap/gmailCopies.js";

const copy = (
  partial: Partial<Parameters<typeof collapseGmailCopies>[0][number]> & { uid: number; role: string | null },
) => ({
  threadId: "T",
  internaldate: 1_000,
  mailboxId: partial.role === "inbox" ? 1 : 2,
  uidvalidity: 1,
  total: partial.role === "all" ? 100_000 : 3,
  ...partial,
});

it("keeps the inbox copy of one message stored in All Mail and Important", () => {
  expect(
    pickThreadCopy([
      { role: "all", total: 100_000, uid: 1 },
      { role: "important", total: 40_000, uid: 2 },
      { role: "inbox", total: 3, uid: 3 },
    ]).role,
  ).toBe("inbox");
});

it("keeps every message sent in the same second, and still drops aligned copies", () => {
  const collapsed = collapseGmailCopies([
    copy({ uid: 10, role: "inbox", mailboxId: 1 }),
    copy({ uid: 11, role: "inbox", mailboxId: 1 }),
    copy({ uid: 100, role: "all", mailboxId: 2, total: 100_000 }),
    copy({ uid: 101, role: "all", mailboxId: 2, total: 100_000 }),
  ]);
  expect(collapsed.members.map((row) => row.uid)).toEqual([10, 11]);
  expect(collapsed.aliases.map((row) => row.uid)).toEqual([100, 101]);
});

it("does not drop a message when the folders do not hold the same set", () => {
  const collapsed = collapseGmailCopies([
    copy({ uid: 100, role: "all", mailboxId: 2, total: 100_000 }),
    copy({ uid: 101, role: "all", mailboxId: 2, total: 100_000 }),
    copy({ uid: 10, role: "inbox", mailboxId: 1 }),
  ]);
  expect(collapsed.members.map((row) => row.uid).sort((a, b) => a - b)).toEqual([10, 100, 101]);
  expect(collapsed.aliases).toEqual([]);
});

it("does not merge two messages that each live in a different folder", () => {
  const collapsed = collapseGmailCopies([
    copy({ uid: 10, role: "inbox", mailboxId: 1 }),
    copy({ uid: 40, role: "trash", mailboxId: 3, total: 2 }),
  ]);
  expect(collapsed.members.map((row) => row.uid).sort((a, b) => a - b)).toEqual([10, 40]);
  expect(collapsed.aliases).toEqual([]);
});

it("does not collapse a trash-only message into a different All Mail message", () => {
  const collapsed = collapseGmailCopies([
    copy({ uid: 40, role: "trash", mailboxId: 3, total: 2 }),
    copy({ uid: 100, role: "all", mailboxId: 2, total: 100_000 }),
  ]);
  expect(collapsed.members.map((row) => row.uid).sort((a, b) => a - b)).toEqual([40, 100]);
  expect(collapsed.aliases).toEqual([]);
});

it("names one copy of a message that is in the inbox, under a label and in All Mail", () => {
  const collapsed = collapseGmailCopies([
    copy({ uid: 10, role: "inbox", mailboxId: 1 }),
    copy({ uid: 20, role: null, mailboxId: 4 }),
    copy({ uid: 100, role: "all", mailboxId: 2 }),
  ]);
  expect(collapsed.members.map((row) => row.uid)).toEqual([10]);
  expect(collapsed.aliases.map((row) => row.uid)).toEqual([20, 100]);
});

it("keeps two messages of the same second, one in the inbox and one under a label", () => {
  const collapsed = collapseGmailCopies([
    copy({ uid: 10, role: "inbox", mailboxId: 1 }),
    copy({ uid: 20, role: null, mailboxId: 4 }),
    copy({ uid: 100, role: "all", mailboxId: 2 }),
    copy({ uid: 101, role: "all", mailboxId: 2 }),
  ]);
  expect(collapsed.members.map((row) => row.uid)).toEqual([10, 20, 100, 101]);
  expect(collapsed.aliases).toEqual([]);
});

it("takes the copies of several messages from one folder", () => {
  const collapsed = collapseGmailCopies([
    copy({ uid: 5, role: null, mailboxId: 4 }),
    copy({ uid: 20, role: null, mailboxId: 4 }),
    copy({ uid: 9, role: null, mailboxId: 5 }),
    copy({ uid: 10, role: null, mailboxId: 5 }),
    copy({ uid: 100, role: "all", mailboxId: 2 }),
    copy({ uid: 101, role: "all", mailboxId: 2 }),
  ]);
  expect(collapsed.members.map((row) => row.uid)).toEqual([5, 20]);
});
