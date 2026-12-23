import { expect, open, test } from "nsh/test";

// The folds that became the Disclosure primitive (docs/DESIGN.md §12): each opens and closes from
// its head, the arrow before its name.

test("a status group of the task list folds from its head", async () => {
  const app = await open("./fixtures/tasks-project-filter.tsx", {
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  await app.waitFor("label:List");
  await app.press("label:List");
  await app.waitFor("text:Write the notes");
  await app.press("label:Group tasks by");
  await app.press("label:Status");
  await app.waitFor("label:Completed 1");
  expect(app.texts()).toContain("Write the notes");
  expect(app.accessibility("label:To do 4")?.expanded).toBe(true);
  await app.press("label:To do 4");
  expect(app.accessibility("label:To do 4")?.expanded).toBe(false);
  // Folded: the Done group's task stays, the To do group's are gone.
  expect(app.texts()).toContain("Tidy the notes");
  expect(app.texts()).not.toContain("Write the notes");
  await app.press("label:To do 4");
  expect(app.accessibility("label:To do 4")?.expanded).toBe(true);
  await app.waitFor("text:Write the notes");
  expect(app.texts()).toContain("Write the notes");
});
