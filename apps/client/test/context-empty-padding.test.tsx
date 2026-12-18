import type { App } from "nsh/test";
import { expect, open, test } from "nsh/test";
import { border, sizes, space } from "../src/components/tokens";

const fixture = "./fixtures/context-empty-padding.tsx";

function expectSymmetricEmptyRow(
  app: App,
  sectionId: string,
  contentSelector: string,
) {
  const section = app.layout(`id:${sectionId}`)!;
  const content = app.layout(`id:${sectionId} >> ${contentSelector}`)!;

  expect(section).toBeTruthy();
  expect(content).toBeTruthy();

  const emptyTop = section.y + sizes.sectionHeader;
  const emptyBottom = section.y + section.height - border.hair;
  const topGap = content.y - emptyTop;
  const bottomGap = emptyBottom - (content.y + content.height);

  expect(topGap).toBeGreaterThanOrEqual(space[8] - 1);
  expect(Math.abs(topGap - bottomGap)).toBeLessThanOrEqual(1);

  return { section, topGap, bottomGap, emptyTop };
}

test("Context panel task empty states have symmetric vertical padding and members panel renders quiet empty state", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  await app.waitFor("text:No tasks yet");

  const tasksEmpty = expectSymmetricEmptyRow(
    app,
    "context-tasks-empty",
    "text:No tasks yet",
  );
  const noOpen = expectSymmetricEmptyRow(
    app,
    "context-tasks-no-open",
    "text:No open tasks",
  );

  // ViewAll in SectionHeading stays rendered, with no duplicate button in the empty row.
  expect(
    app.shows("id:context-tasks-no-open >> label:View all tasks >> nth=0"),
  ).toBe(true);
  expect(
    app.shows("id:context-tasks-no-open >> label:View all tasks >> nth=1"),
  ).toBe(false);

  expect(tasksEmpty.section.height).toBe(noOpen.section.height);
  expect(
    app.shows("id:context-members-empty >> text:Nothing is waiting for you"),
  ).toBe(true);
});
