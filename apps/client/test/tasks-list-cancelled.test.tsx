import { expect, open, test } from "nsh/test";

// The List view, grouped by what a task is part of: a parent heads its rows while any of them is
// on the page. The host leaves a cancelled subtask out of its parent's count, and the subtask is
// a row on the board until it is put away, so it must not go missing from the list, at any depth.

const fixture = "./fixtures/tasks-list-cancelled.tsx";

test("a cancelled subtask stays under its parent in the grouped list, at any depth", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 900,
    locale: "en-US",
  });
  await app.waitFor("text:Parent with a live child");
  await app.press("label:List");
  // The grouped list's own heading; the Board view has none.
  await app.waitFor("text:Not part of anything");
  await app.wait(300);
  const texts = app.texts();
  /** Where a text is on the page, reading down; a text that is not there fails the test. */
  const place = (text: string) => {
    const at = texts.indexOf(text);
    if (at === -1) {
      throw new Error(
        `"${text}" is not on the page. What is: ${texts.join(" | ")}`,
      );
    }
    return at;
  };

  // Each cancelled parent is a group's heading, saying what the host counts, which is nothing.
  expect(texts).toContain("#3 · 0 subtasks · 0/0 done");
  expect(texts).toContain("#5 · 0 subtasks · 0/0 done");
  // Every row under them is on the page, after the heading of the parent it is part of.
  expect(place("Parent all cancelled")).toBeLessThan(
    place("Child cancelled alone"),
  );
  expect(place("Grandparent cancelled")).toBeLessThan(
    place("Parent cancelled in the middle"),
  );
  expect(place("Parent cancelled in the middle")).toBeLessThan(
    place("Grandchild cancelled"),
  );
  // The live family as before; and what stands alone comes after the groups, on its own.
  expect(place("Parent with a live child")).toBeLessThan(
    place("Child still live"),
  );
  expect(place("Grandchild cancelled")).toBeLessThan(
    place("Not part of anything"),
  );
  expect(place("Not part of anything")).toBeLessThan(place("Standing alone"));
});
