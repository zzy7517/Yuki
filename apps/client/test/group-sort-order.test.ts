import type { ConversationSummary } from "@yuki/client-contracts";
import { expect, test } from "nsh/test";
import {
  arrangeAfterDrop,
  arrangeGroups,
  dropIndexAt,
  moveGroupTo,
} from "../src/navigation/group-sort";
import {
  expandedContacts,
  foldedProjects,
  foldProjects,
} from "../src/navigation/group-sort-preference";

const now = 1_700_000_000_000;
const group = (id: string, name: string, at: number): ConversationSummary => ({
  id,
  projectId: "p-site",
  kind: "group",
  name,
  archived: false,
  stewardId: null,
  participants: [],
  lastSeq: 0,
  readSeq: 0,
  unread: 0,
  preview: "",
  lastMessageAt: at,
  createdAt: now,
  updatedAt: at,
});

const names = (groups: ConversationSummary[]) => groups.map((one) => one.name);

const launch = group("launch", "Launch", now);
const pricing = group("pricing", "Pricing page", now - 60_000);
const docs = group("docs", "docs", now - 120_000);

test("recent reads the newest word first, and a name settles a tie", () => {
  expect(names(arrangeGroups([launch, pricing, docs], "recent", []))).toEqual([
    "Launch",
    "Pricing page",
    "docs",
  ]);
  // Two groups that have said nothing since the same moment: their names decide, as a person
  // reads them (case does not count).
  const b = group("b", "Beta", now);
  const a = group("a", "alpha", now);
  expect(names(arrangeGroups([b, a], "recent", []))).toEqual(["alpha", "Beta"]);
});

test("A to Z reads names as a person does: case and width do not count, digits do", () => {
  expect(names(arrangeGroups([launch, pricing, docs], "az", []))).toEqual([
    "docs",
    "Launch",
    "Pricing page",
  ]);
  const ten = group("ten", "Room 10", now);
  const nine = group("nine", "Room 9", now);
  expect(names(arrangeGroups([ten, nine], "az", []))).toEqual([
    "Room 9",
    "Room 10",
  ]);
});

test("manual keeps the arrangement, and puts what it does not name after it", () => {
  const order = ["docs", "launch"];
  expect(
    names(arrangeGroups([launch, pricing, docs], "manual", order)),
  ).toEqual(["docs", "Launch", "Pricing page"]);
  // Nothing arranged yet: the list reads as it did, so turning manual on changes nothing.
  expect(names(arrangeGroups([launch, pricing, docs], "manual", []))).toEqual([
    "Launch",
    "Pricing page",
    "docs",
  ]);
});

test("a drop lands where the rows that stay have their middle above it", () => {
  // Three rows of 52, the first at 0: the second row's middle is 78 and the third's 130, so a
  // drop between them counts one place and the dropped row stands second.
  const rows = [
    { id: "launch", top: 0, height: 52 },
    { id: "pricing", top: 52, height: 52 },
    { id: "docs", top: 104, height: 52 },
  ];
  expect(dropIndexAt(rows, "launch", 0)).toBe(0);
  expect(dropIndexAt(rows, "launch", 78)).toBe(0);
  expect(dropIndexAt(rows, "launch", 79)).toBe(1);
  expect(dropIndexAt(rows, "launch", 130)).toBe(1);
  expect(dropIndexAt(rows, "launch", 200)).toBe(2);
});

test("a moved id leaves its place and takes the one it was dropped in", () => {
  expect(moveGroupTo(["a", "b", "c"], "c", 0)).toEqual(["c", "a", "b"]);
  expect(moveGroupTo(["a", "b", "c"], "a", 2)).toEqual(["b", "c", "a"]);
  expect(moveGroupTo(["a", "b", "c"], "b", 1)).toEqual(["a", "b", "c"]);
  expect(moveGroupTo(["a", "b", "c"], "a", 99)).toEqual(["b", "c", "a"]);
  // Only the rows of `among` are counted, as a drop counts only the rows the list shows; the
  // other ids keep their places.
  expect(moveGroupTo(["a", "x", "b", "c"], "c", 0, ["a", "b", "c"])).toEqual([
    "c",
    "a",
    "x",
    "b",
  ]);
  expect(moveGroupTo(["a", "x", "b", "c"], "a", 1, ["a", "b", "c"])).toEqual([
    "x",
    "b",
    "a",
    "c",
  ]);
});

test("a drop keeps the ids the list does not show now in their places", () => {
  // Pricing page is archived: Docs dropped above Launch, it is still first for when it comes back.
  expect(
    arrangeAfterDrop(
      ["pricing", "launch", "docs"],
      ["launch", "docs"],
      "docs",
      0,
    ),
  ).toEqual(["pricing", "docs", "launch"]);
  // Each stays after the row it was after: `away` after a, `gone` after b.
  expect(
    arrangeAfterDrop(["a", "away", "b", "gone", "c"], ["a", "b", "c"], "c", 1),
  ).toEqual(["a", "away", "c", "b", "gone"]);
  // A group the arrangement does not name yet is kept where the list shows it.
  expect(
    arrangeAfterDrop(
      ["launch", "docs"],
      ["launch", "docs", "fresh"],
      "fresh",
      0,
    ),
  ).toEqual(["fresh", "launch", "docs"]);
  // Nothing away: the list's own order.
  expect(
    arrangeAfterDrop(
      ["pricing", "launch", "docs"],
      ["pricing", "launch", "docs"],
      "pricing",
      9,
    ),
  ).toEqual(["launch", "docs", "pricing"]);
});

test("foldProjects separates direct project expansion from the unnamed freeChats folder", () => {
  foldedProjects.set([]);
  expandedContacts.set([]);

  foldProjects(["p-site", ""], false, true);
  expect(expandedContacts.get()).toEqual(["p-site"]);
  expect(foldedProjects.get()).toEqual([]);

  foldProjects(["p-site", ""], true, true);
  expect(expandedContacts.get()).toEqual([]);
  expect(foldedProjects.get()).toEqual([""]);

  foldProjects(["p-site", ""], true, false);
  expect(foldedProjects.get()).toEqual(["", "p-site"]);
});
