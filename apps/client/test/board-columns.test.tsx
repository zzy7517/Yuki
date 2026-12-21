import { expect, open, test } from "nsh/test";

// Every status the board draws is a column of one width, the two that are put away last included:
// a status that holds a task keeps the room for its cards, and its name is a heading on the
// header's line, not a rail turned on its side beside a bare count.
const fixture = "./fixtures/tasks-list-cancelled.tsx";
const statuses = [
  "To do",
  "In progress",
  "In review",
  "Blocked",
  "Completed",
  "Backlog",
  "Cancelled",
];

test("the board's columns are all of one width, backlog and cancelled included", async () => {
  const app = await open(fixture, {
    width: 2400,
    height: 900,
    locale: "en-US",
  });
  await app.waitFor("label:Board");
  await app.press("label:Board");
  await app.waitFor("text:Backlog");
  await app.wait(300);
  const heads = statuses.map((name) => {
    const layout = app.layout(`text:${name}`);
    if (!layout) throw new Error(`"${name}" has no column on the board`);
    return layout;
  });
  // One header line: no column's name runs down the side, below the others.
  expect(new Set(heads.map((head) => head.y)).size).toBe(1);
  // One column width apart, the last two as far from their neighbour as the first.
  const steps = heads.slice(1).map((head, at) => head.x - heads[at].x);
  expect(new Set(steps.map((step) => Math.round(step))).size).toBe(1);
  // The cancelled tasks are cards of their column, not counted behind a rail.
  expect(app.shows("text:Parent all cancelled")).toBe(true);
  expect(app.shows("text:Grandchild cancelled")).toBe(true);
});
