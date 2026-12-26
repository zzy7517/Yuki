import type { MessageView } from "@yuki/client-contracts";
import { expect, open, test } from "nsh/test";
import {
  isQueuedMessageEditing,
  resolveQueuedEditSaveDecision,
  shouldRenewQueuedEditLease,
  supportsInPlaceQueuedEdit,
} from "../src/pages/chat/queued-message-edit";

const fixture = "./fixtures/composer-experience.tsx";
const input = "id:editor";

function queuedRow(id: string, text: string, editing = false): MessageView {
  return {
    id,
    conversationId: "conv-1",
    seq: 10,
    kind: "message",
    author: "user",
    agentId: null,
    text,
    thinking: "",
    status: "done",
    revision: 1,
    mentions: [],
    rootMessageId: null,
    replyToId: null,
    data: editing
      ? { delivery: "queue", editing: true }
      : { delivery: "queue" },
    createdAt: 1000,
    updatedAt: 1000,
  };
}

test("supportsInPlaceQueuedEdit requires all three host capability ops", () => {
  const full = new Set([
    "conversations.editQueuedLock",
    "conversations.editQueuedUnlock",
    "conversations.editQueuedSave",
  ]);
  expect(supportsInPlaceQueuedEdit({ can: (op) => full.has(op) })).toBe(true);

  const partial = new Set([
    "conversations.editQueuedLock",
    "conversations.editQueuedSave",
  ]);
  expect(supportsInPlaceQueuedEdit({ can: (op) => partial.has(op) })).toBe(
    false,
  );
  expect(supportsInPlaceQueuedEdit({ can: () => false })).toBe(false);
});

test("shouldRenewQueuedEditLease renews only while editing, visible, and foregrounded", () => {
  expect(
    shouldRenewQueuedEditLease({
      editing: true,
      active: true,
      lifecycleState: "active",
      documentHidden: false,
    }),
  ).toBe(true);
  expect(
    shouldRenewQueuedEditLease({
      editing: false,
      active: true,
      lifecycleState: "active",
      documentHidden: false,
    }),
  ).toBe(false);
  expect(
    shouldRenewQueuedEditLease({
      editing: true,
      active: false,
      lifecycleState: "active",
      documentHidden: false,
    }),
  ).toBe(false);
  expect(
    shouldRenewQueuedEditLease({
      editing: true,
      active: true,
      lifecycleState: "background",
      documentHidden: false,
    }),
  ).toBe(false);
  expect(
    shouldRenewQueuedEditLease({
      editing: true,
      active: true,
      lifecycleState: "active",
      documentHidden: true,
    }),
  ).toBe(false);
});

test("resolveQueuedEditSaveDecision distinguishes empty, unchanged, and real edits", () => {
  const session = {
    originalText: "hello world",
    originalBlocks: undefined,
  };
  expect(
    resolveQueuedEditSaveDecision(session, {
      text: "   ",
      hasAttachments: false,
    }),
  ).toBe("empty");
  expect(
    resolveQueuedEditSaveDecision(session, {
      text: "hello world",
      hasAttachments: false,
    }),
  ).toBe("unchanged");
  expect(
    resolveQueuedEditSaveDecision(session, {
      text: "hello updated",
      hasAttachments: false,
    }),
  ).toBe("save");
  expect(
    resolveQueuedEditSaveDecision(session, {
      text: "",
      hasAttachments: true,
    }),
  ).toBe("save");
});

test("isQueuedMessageEditing detects both local edit session and host lease marker", () => {
  expect(isQueuedMessageEditing(queuedRow("m1", "a", false), "m1")).toBe(true);
  expect(isQueuedMessageEditing(queuedRow("m1", "a", false), "m2")).toBe(false);
  expect(isQueuedMessageEditing(queuedRow("m1", "a", true), undefined)).toBe(
    true,
  );
  expect(isQueuedMessageEditing(queuedRow("m1", "a", false), undefined)).toBe(
    false,
  );
});

test("in-place queued edit locks row in place, stashes and restores draft on cancel, saves edits, and keeps draft if row is sent", async () => {
  const app = await open(fixture, {
    width: 960,
    height: 760,
    locale: "en-US",
    platform: "macos",
    urlScheme: "yuki://fixture/composer?inPlace=1",
  });
  await app.waitFor(input);

  // User already has an unsent draft in the composer.
  await app.type(input, "my unsent draft");
  await app.press("label:Queue two");
  await app.waitFor("id:composer-held-queue");

  // Click edit on held-1 -> row stays in place dimmed as Editing, composer loads held-1 text.
  await app.press("label:Edit queued message: first queued task");
  await app.waitFor("id:queued-row-editing");
  await app.waitFor("id:queued-edit-banner");
  expect(app.shows("text:Editing")).toBe(true);
  await app.waitUntil(() =>
    (app.value(input) ?? "").includes("first queued task"),
  );
  expect(app.texts().join("\n")).toContain("conversations.editQueuedLock");

  // Press Escape -> unlocks row and restores the original unsent draft losslessly.
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:queued-edit-banner"));
  await app.waitUntil(() =>
    (app.value(input) ?? "").includes("my unsent draft"),
  );
  expect(app.texts().join("\n")).toContain("conversations.editQueuedUnlock");

  // Edit held-1 again, revise text, and save in place -> row updates and draft restores.
  await app.press("label:Edit queued message: first queued task");
  await app.waitFor("id:queued-edit-banner");
  await app.clear(input);
  await app.type(input, "revised first task");
  await app.press("label:Save");
  await app.waitUntil(() => !app.shows("id:queued-edit-banner"));
  await app.waitUntil(() =>
    app.shows("label:Queued message: revised first task"),
  );
  await app.waitUntil(() =>
    (app.value(input) ?? "").includes("my unsent draft"),
  );
  expect(app.texts().join("\n")).toContain("conversations.editQueuedSave");

  // If the queued row leaves the queue mid-edit, edited wording is preserved as an ordinary draft.
  await app.press("label:Edit queued message: revised first task");
  await app.waitFor("id:queued-edit-banner");
  await app.clear(input);
  await app.type(input, "in-progress edit kept");
  await app.press("label:Deliver first held");
  await app.waitUntil(() => !app.shows("id:queued-edit-banner"));
  expect(app.value(input)).toContain("in-progress edit kept");
});
