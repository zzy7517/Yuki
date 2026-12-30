/**
 * W13-12 Core Families Node-vs-Blood Side-by-Side Differential Suite.
 *
 * Compares Node Host (`startHost`) vs Standalone Blood Host (`launchStandaloneBloodHost`)
 * on identical cloned `0084` temp SQLite DBs across:
 *   - `prompts`, `usage`, `inbox`, `machines`, `places`, `runtimeProfiles`
 *   - `agents` (update/delete/setDefault/runtimes/resolveRuntime)
 *   - `projects` (update/delete/addDirectory/setPrimaryDirectory/removeDirectory)
 *   - `tasks` (update/delete/addDependency/removeDependency/archive/unarchive/setSettings)
 *   - `schedules` (update/pause/resume/delete/runs)
 *
 * Zero `~/.yuki` access; temp dirs and loopback TCP only.
 */
import { existsSync, mkdirSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import {
  DifferentialHarness,
  WireError,
  entityId,
  hasBloodBin,
  isRecord,
  queryRows,
  requireStringField,
} from "./blood-diff-harness";

const activeHarnesses: DifferentialHarness[] = [];

afterEach(async () => {
  while (activeHarnesses.length > 0) {
    const h = activeHarnesses.pop();
    if (h !== undefined) {
      await h.dispose();
    }
  }
});

function modelUsageByName(
  models: unknown,
): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  if (!Array.isArray(models)) {
    return out;
  }
  for (const item of models) {
    if (isRecord(item) && typeof item.model === "string") {
      out.set(item.model, item);
    }
  }
  return out;
}

function projectPrimaryDirectoryId(reply: unknown): string {
  if (!isRecord(reply) || !isRecord(reply.project)) {
    throw new TypeError("expected project in reply");
  }
  const dirs = reply.project.directories;
  if (!Array.isArray(dirs) || dirs.length === 0) {
    throw new TypeError("expected non-empty project.directories");
  }
  const first: unknown = dirs[0];
  if (!isRecord(first)) {
    throw new TypeError("expected directory record");
  }
  return requireStringField(first, "id");
}

function findPrimaryId(list: unknown): string {
  if (!Array.isArray(list)) {
    throw new TypeError("expected machines.list array");
  }
  for (const item of list) {
    if (isRecord(item) && item.kind === "primary") {
      return requireStringField(item, "id");
    }
  }
  throw new Error("no primary machine in machines.list");
}

function taskIdAt(reply: unknown, idx: number): string {
  if (!isRecord(reply) || !Array.isArray(reply.tasks)) {
    throw new TypeError("expected tasks array");
  }
  const item: unknown = reply.tasks[idx];
  if (!isRecord(item)) {
    throw new TypeError(`expected task at index ${String(idx)}`);
  }
  return requireStringField(item, "id");
}

async function waitForSection(
  harness: DifferentialHarness,
  target: string,
  section: string,
): Promise<void> {
  harness.nodeWire?.wire.subscribe(target);
  harness.bloodWire?.wire.subscribe(target);
  await expect
    .poll(
      () =>
        harness.nodeWire?.state().targets[target]?.sections[section] !==
          undefined &&
        harness.bloodWire?.state().targets[target]?.sections[section] !==
          undefined,
      { message: `waiting for ${target}.${section}` },
    )
    .toBe(true);
}

describe.skipIf(!hasBloodBin)(
  "W13-12 Node-vs-Blood Differential — Core Families",
  () => {
    it("prompts: CRUD, slug/name refusals, state snapshot, restart persistence, and db-check", async () => {
      const harness = await DifferentialHarness.create();
      activeHarnesses.push(harness);

      const created = await harness.callBoth("prompts", "create", {
        name: "Release Gate",
        slug: "release-gate",
        description: "Verify all checks before shipping",
        prompt: "Run checks and summarize findings.",
      });
      expect(created.argErrors).toEqual([]);
      expect(created.nodeResultErrors).toEqual([]);
      expect(created.bloodResultErrors).toEqual([]);
      expect(harness.normalize(created.blood)).toEqual(
        harness.normalize(created.node),
      );

      const nodePromptId = entityId(created.node, "prompt");
      const bloodPromptId = entityId(created.blood, "prompt");

      // Duplicate slug refusal
      const dupSlug = await harness.refuseBoth("prompts", "create", {
        name: "Release Gate 2",
        slug: "release-gate",
        prompt: "Duplicate slug must fail.",
      });
      expect(dupSlug.nodeErr).toBeInstanceOf(WireError);
      expect(dupSlug.bloodErr).toBeInstanceOf(WireError);
      expect(dupSlug.bloodErr?.problem?.code).toBe(
        dupSlug.nodeErr?.problem?.code,
      );

      // Invalid slug refusal
      const badSlug = await harness.refuseBoth("prompts", "create", {
        name: "Bad",
        slug: "Invalid Slug!",
        prompt: "Invalid slug must fail.",
      });
      expect(badSlug.nodeErr).toBeInstanceOf(WireError);
      expect(badSlug.bloodErr).toBeInstanceOf(WireError);
      expect(badSlug.bloodErr?.problem?.code).toBe(
        badSlug.nodeErr?.problem?.code,
      );

      // Update prompt (rename + clear description)
      const updated = await harness.callBoth(
        "prompts",
        "update",
        {
          id: nodePromptId,
          name: "Release Gate v2",
          description: null,
          prompt: "Updated prompt body.",
        },
        {
          id: bloodPromptId,
          name: "Release Gate v2",
          description: null,
          prompt: "Updated prompt body.",
        },
      );
      expect(updated.argErrors).toEqual([]);
      expect(updated.nodeResultErrors).toEqual([]);
      expect(updated.bloodResultErrors).toEqual([]);
      expect(harness.normalize(updated.blood)).toEqual(
        harness.normalize(updated.node),
      );

      // Create second prompt to keep across restart, delete first
      const kept = await harness.callBoth("prompts", "create", {
        name: "Keep Me",
        slug: "keep-me",
        prompt: "Survives restart.",
      });
      expect(harness.normalize(kept.blood)).toEqual(
        harness.normalize(kept.node),
      );

      const deleted = await harness.callBoth(
        "prompts",
        "delete",
        { id: nodePromptId },
        { id: bloodPromptId },
      );
      expect(deleted.node).toEqual({ deleted: true });
      expect(deleted.blood).toEqual({ deleted: true });

      const deletedMissing = await harness.callBoth("prompts", "delete", {
        id: "prompt-does-not-exist",
      });
      expect(deletedMissing.node).toEqual({ deleted: false });
      expect(deletedMissing.blood).toEqual({ deleted: false });

      // Update missing prompt refusal
      const updMissing = await harness.refuseBoth("prompts", "update", {
        id: "prompt-does-not-exist",
        name: "Ghost",
      });
      expect(updMissing.nodeErr).toBeInstanceOf(WireError);
      expect(updMissing.bloodErr).toBeInstanceOf(WireError);
      expect(updMissing.bloodErr?.problem?.code).toBe(
        updMissing.nodeErr?.problem?.code,
      );

      // Restart & verify state + DB parity
      await harness.restartBoth();
      await waitForSection(harness, "prompts", "list");
      expect(
        harness.normalize(harness.bloodWire?.state().targets.prompts?.sections),
      ).toEqual(
        harness.normalize(harness.nodeWire?.state().targets.prompts?.sections),
      );

      await harness.stopBoth();
      const nodeDb = `${harness.nodeDataDir}/yuki.sqlite`;
      const bloodDb = `${harness.bloodDataDir}/yuki.sqlite`;
      expect(harness.verifyDatabase(nodeDb).exitCode).toBe(0);
      expect(harness.verifyDatabase(bloodDb).exitCode).toBe(0);
      expect(
        queryRows(
          bloodDb,
          "SELECT name, slug, description, prompt FROM prompt_shortcut ORDER BY slug;",
        ),
      ).toEqual(
        queryRows(
          nodeDb,
          "SELECT name, slug, description, prompt FROM prompt_shortcut ORDER BY slug;",
        ),
      );
    }, 30_000);

    it("usage: 9-section state snapshot, custom prices, PM 200 provider_cost precedence, refusals, and restart", async () => {
      const now = Date.now();
      const harness = await DifferentialHarness.create({
        seedDb: (db) => {
          db.exec(`INSERT INTO usage
            (at, provider, model, status, input, output, total, provider_cost, cost, price_known)
            VALUES
              (${String(now - 4000)}, 'meter', 'reported', 'ok', 1000, 500, 1500, 1.25, 0, 0),
              (${String(now - 3000)}, 'meter', 'free', 'ok', 1000, 500, 1500, 0, 8, 1),
              (${String(now - 2000)}, 'meter', 'stored', 'ok', 1000, 500, 1500, NULL, 0.125, 1),
              (${String(now - 1000)}, 'meter', 'unknown', 'ok', 1000, 500, 1500, NULL, 0, 0)`);
        },
      });
      activeHarnesses.push(harness);

      await waitForSection(harness, "usage", "providers");
      const nodeSections =
        harness.nodeWire?.state().targets.usage?.sections ?? {};
      const bloodSections =
        harness.bloodWire?.state().targets.usage?.sections ?? {};
      expect(Object.keys(bloodSections).toSorted()).toEqual(
        Object.keys(nodeSections).toSorted(),
      );

      // PM 200 value assertions: authoritative provider_cost (including 0) wins over stored cost.
      const nodeModels = modelUsageByName(nodeSections.models);
      const bloodModels = modelUsageByName(bloodSections.models);
      for (const [label, map] of [
        ["Node", nodeModels],
        ["Blood", bloodModels],
      ] as const) {
        expect(map.get("reported"), `${label} reported`).toMatchObject({
          provider: "meter",
          cost: 1.25,
          providerCost: 1.25,
          unpriced: 0,
        });
        expect(map.get("free"), `${label} free (PM 200)`).toMatchObject({
          provider: "meter",
          cost: 0,
          providerCost: 0,
          unpriced: 0,
        });
        expect(map.get("unknown"), `${label} unknown`).toMatchObject({
          provider: "meter",
          cost: 0,
          unpriced: 1,
        });
      }
      // W13-12 KNOWN DISCREPANCY (D-06): `usage` state projection for `price_known = 1, provider_cost = NULL`
      // Node (`apps/host/src/usage/aggregate.ts:144-174`) always re-prices against live catalog/custom overrides
      // (never falling back to stored `cost`), returning `{ cost: 0, unpriced: 1 }` for unknown catalog models;
      // Blood (`native/server/domain_usage.blood:350-358`) falls back to `stored_cost` when `price_known = 1`,
      // returning `{ cost: 0.125, unpriced: 0 }`. Pin both exact values and assert exact parity on the other 3 rows.
      expect(nodeModels.get("stored"), "Node stored (D-06)").toMatchObject({
        provider: "meter",
        cost: 0,
        unpriced: 1,
      });
      expect(bloodModels.get("stored"), "Blood stored (D-06)").toMatchObject({
        provider: "meter",
        cost: 0.125,
        unpriced: 0,
      });
      for (const modelName of ["reported", "free", "unknown"] as const) {
        expect(harness.normalize(bloodModels.get(modelName))).toEqual(
          harness.normalize(nodeModels.get(modelName)),
        );
      }

      // Set custom price on unpriced model and verify live state push updates cost (1000*2 + 500*4)/1e6 = 0.004
      const setPrice = await harness.callBoth("usage", "setCustomPrice", {
        provider: "meter",
        model: "unknown",
        input: 2,
        output: 4,
      });
      expect(setPrice.argErrors).toEqual([]);
      expect(setPrice.nodeResultErrors).toEqual([]);
      expect(setPrice.bloodResultErrors).toEqual([]);
      expect(harness.normalize(setPrice.blood)).toEqual(
        harness.normalize(setPrice.node),
      );

      await expect
        .poll(() => {
          const nm = modelUsageByName(
            harness.nodeWire?.state().targets.usage?.sections.models,
          ).get("unknown");
          const bm = modelUsageByName(
            harness.bloodWire?.state().targets.usage?.sections.models,
          ).get("unknown");
          return (
            nm?.unpriced === 0 &&
            bm?.unpriced === 0 &&
            nm.cost === 0.004 &&
            bm.cost === 0.004
          );
        })
        .toBe(true);

      // Refusal on negative price
      const negPrice = await harness.refuseBoth("usage", "setCustomPrice", {
        provider: "meter",
        model: "bad",
        input: -1,
        output: 1,
      });
      expect(negPrice.nodeErr).toBeInstanceOf(WireError);
      expect(negPrice.bloodErr).toBeInstanceOf(WireError);

      // Delete custom price (existing + missing)
      const delExisting = await harness.callBoth("usage", "deleteCustomPrice", {
        provider: "meter",
        model: "unknown",
      });
      expect(delExisting.node).toEqual({ removed: true });
      expect(delExisting.blood).toEqual({ removed: true });

      const delMissing = await harness.callBoth("usage", "deleteCustomPrice", {
        provider: "meter",
        model: "never-existed",
      });
      expect(delMissing.node).toEqual({ removed: false });
      expect(delMissing.blood).toEqual({ removed: false });

      // Set a persistent custom price and verify restart + DB parity
      await harness.callBoth("usage", "setCustomPrice", {
        provider: "meter",
        model: "persisted-model",
        input: 1.5,
        output: 3.5,
      });
      await harness.restartBoth();
      await waitForSection(harness, "usage", "customPrices");
      expect(
        harness.normalize(
          harness.bloodWire?.state().targets.usage?.sections.customPrices,
        ),
      ).toEqual(
        harness.normalize(
          harness.nodeWire?.state().targets.usage?.sections.customPrices,
        ),
      );

      await harness.stopBoth();
      const nodeDb = `${harness.nodeDataDir}/yuki.sqlite`;
      const bloodDb = `${harness.bloodDataDir}/yuki.sqlite`;
      expect(
        queryRows(
          bloodDb,
          "SELECT provider, model, input, output FROM usage_custom_price ORDER BY model;",
        ),
      ).toEqual(
        queryRows(
          nodeDb,
          "SELECT provider, model, input, output FROM usage_custom_price ORDER BY model;",
        ),
      );
    }, 30_000);

    it("inbox: markRead, answer, review accept/refusals, 4-section state snapshot, and restart", async () => {
      const now = Date.now();
      const harness = await DifferentialHarness.create({
        seedDb: (db) => {
          db.prepare(
            "INSERT INTO machine (id, kind, name, status, os, created_at) VALUES ('primary', 'primary', 'local', 'online', ?, ?)",
          ).run(process.platform, now);
          db.prepare(
            "INSERT INTO agent (id, name, runtime, instructions, created_at, updated_at) VALUES ('ag-1', 'Scout', 'claude', '', ?, ?)",
          ).run(now, now);
          db.prepare(
            "INSERT INTO project (id, project_mode, machine_id, name, kind, archived, description, created_at, updated_at) VALUES ('proj-1', 'local', 'primary', 'InboxProj', 'project', 0, '', ?, ?)",
          ).run(now, now);
          db.prepare(
            "INSERT INTO task (id, number, project_id, title, description, status, assignee_agent, workspace_mode, created_at, updated_at) VALUES ('task-rev', 1, 'proj-1', 'Review Me', 'Deliverable', 'in_review', 'ag-1', 'local', ?, ?)",
          ).run(now, now);
          db.prepare(
            "INSERT INTO conversation (id, project_id, kind, name, scope, task_id, archived, created_at, updated_at) VALUES ('conv-task-rev', 'proj-1', 'group', 'Review Me', 'task', 'task-rev', 0, ?, ?)",
          ).run(now, now);
          db.prepare(
            "INSERT INTO participant (conversation_id, agent_id, invited_at) VALUES ('conv-task-rev', 'ag-1', ?)",
          ).run(now);
          db.prepare(
            "INSERT INTO task_activity (id, task_id, kind, actor, body, data, created_at) VALUES ('act-1', 'task-rev', 'status', 'agent', 'Ready for review', '{\"from\":\"in_progress\",\"to\":\"in_review\"}', ?)",
          ).run(now);
          db.prepare(
            "INSERT INTO task_question (id, task_id, agent_id, conversation_id, prompt, options, multi, status, revision, created_at, updated_at) VALUES ('q-1', 'task-rev', 'ag-1', 'conv-task-rev', 'Ship v1?', '[]', 0, 'pending', 1, ?, ?)",
          ).run(now, now);
          db.prepare(
            "INSERT INTO inbox_item (id, task_id, kind, unread, archived, held, title, number, detail, status, at, surfaced_at) VALUES ('item-1', 'task-rev', 'review', 1, 0, 0, 'Review Me', 1, 'Ready', 'in_review', ?, ?)",
          ).run(now, now);
        },
      });
      activeHarnesses.push(harness);

      await waitForSection(harness, "inbox", "reviews");
      const nodeInbox = harness.nodeWire?.state().targets.inbox?.sections ?? {};
      const bloodInbox =
        harness.bloodWire?.state().targets.inbox?.sections ?? {};
      expect(Object.keys(bloodInbox).toSorted()).toEqual(
        Object.keys(nodeInbox).toSorted(),
      );

      // Extract deterministic review ID from state snapshot on both hosts
      const nodeReviews = nodeInbox.reviews;
      const bloodReviews = bloodInbox.reviews;
      expect(Array.isArray(nodeReviews)).toBe(true);
      expect(Array.isArray(bloodReviews)).toBe(true);
      const nodeRevId =
        Array.isArray(nodeReviews) && isRecord(nodeReviews[0])
          ? requireStringField(nodeReviews[0], "id")
          : "";
      const bloodRevId =
        Array.isArray(bloodReviews) && isRecord(bloodReviews[0])
          ? requireStringField(bloodReviews[0], "id")
          : "";
      expect(bloodRevId).toBe(nodeRevId);
      expect(nodeRevId).toBe("review:act-1:");

      // inbox.markRead (mark read, then mark unread)
      const markRead = await harness.callBoth("inbox", "markRead", {
        ids: ["item-1"],
      });
      expect(markRead.argErrors).toEqual([]);
      expect(markRead.nodeResultErrors).toEqual([]);
      expect(markRead.bloodResultErrors).toEqual([]);
      expect(markRead.blood).toEqual(markRead.node);

      const markUnread = await harness.callBoth("inbox", "markRead", {
        ids: ["item-1"],
        unread: true,
      });
      expect(markUnread.blood).toEqual(markUnread.node);

      // inbox.answer on pending question
      const answered = await harness.callBoth("inbox", "answer", {
        id: "q-1",
        response: { kind: "freeform", text: "Yes, ship it." },
      });
      expect(answered.argErrors).toEqual([]);
      expect(answered.nodeResultErrors).toEqual([]);
      expect(answered.bloodResultErrors).toEqual([]);
      expect(harness.normalize(answered.blood)).toEqual(
        harness.normalize(answered.node),
      );

      // Refusal: answering unknown question id
      const badAnswer = await harness.refuseBoth("inbox", "answer", {
        id: "q-does-not-exist",
        response: { kind: "none" },
      });
      expect(badAnswer.nodeErr).toBeInstanceOf(WireError);
      expect(badAnswer.bloodErr).toBeInstanceOf(WireError);

      // Refusal: review with stale delivery id
      const badReview = await harness.refuseBoth("inbox", "review", {
        taskId: "task-rev",
        id: "review:stale:",
        decision: "accept",
      });
      expect(badReview.nodeErr).toBeInstanceOf(WireError);
      expect(badReview.bloodErr).toBeInstanceOf(WireError);
      expect(badReview.bloodErr?.problem?.code).toBe(
        badReview.nodeErr?.problem?.code,
      );

      // Accept review -> task transitions to done
      const accepted = await harness.callBoth("inbox", "review", {
        taskId: "task-rev",
        id: nodeRevId,
        decision: "accept",
      });
      expect(accepted.argErrors).toEqual([]);
      expect(accepted.nodeResultErrors).toEqual([]);
      expect(accepted.bloodResultErrors).toEqual([]);
      expect(accepted.blood).toEqual(accepted.node);

      await harness.restartBoth();
      await harness.stopBoth();
      const nodeDb = `${harness.nodeDataDir}/yuki.sqlite`;
      const bloodDb = `${harness.bloodDataDir}/yuki.sqlite`;
      expect(
        queryRows(bloodDb, "SELECT id, status FROM task ORDER BY id;"),
      ).toEqual(queryRows(nodeDb, "SELECT id, status FROM task ORDER BY id;"));
      expect(
        queryRows(bloodDb, "SELECT id, status FROM task_question ORDER BY id;"),
      ).toEqual(
        queryRows(nodeDb, "SELECT id, status FROM task_question ORDER BY id;"),
      );
    }, 30_000);

    it("machines & places: resources, capabilities, resolve, mkdir, list, remember, importRecent, refusals, and restart", async () => {
      const harness = await DifferentialHarness.create();
      activeHarnesses.push(harness);

      // Look up each host's real primary machine ID from its `machines` state snapshot.
      await waitForSection(harness, "machines", "list");
      const nodePrimaryId = findPrimaryId(
        harness.nodeWire?.state().targets.machines?.sections.list,
      );
      const bloodPrimaryId = findPrimaryId(
        harness.bloodWire?.state().targets.machines?.sections.list,
      );

      // machines.resources on primary
      const res = await harness.callBoth(
        "machines",
        "resources",
        { machineId: nodePrimaryId },
        { machineId: bloodPrimaryId },
      );
      expect(res.argErrors).toEqual([]);
      expect(res.nodeResultErrors).toEqual([]);
      expect(res.bloodResultErrors).toEqual([]);
      expect(isRecord(res.node) && res.node.machineId).toBe(nodePrimaryId);
      expect(isRecord(res.blood) && res.blood.machineId).toBe(bloodPrimaryId);
      expect(isRecord(res.node) && res.node.platform).toBe(process.platform);
      expect(isRecord(res.blood) && res.blood.platform).toBe(process.platform);

      // machines.resources refusal on unknown machine
      const badMach = await harness.refuseBoth("machines", "resources", {
        machineId: "machine-does-not-exist",
      });
      expect(badMach.nodeErr).toBeInstanceOf(WireError);
      expect(badMach.bloodErr).toBeInstanceOf(WireError);

      // places.capabilities
      const caps = await harness.callBoth("places", "capabilities", {});
      expect(caps.argErrors).toEqual([]);
      expect(caps.nodeResultErrors).toEqual([]);
      expect(caps.bloodResultErrors).toEqual([]);
      expect(isRecord(caps.blood) && caps.blood.flavor).toBe(
        isRecord(caps.node) ? caps.node.flavor : undefined,
      );

      // places.mkdir in separate per-host subdirs so they do not collide
      const nodeParent = `${harness.rootDir}/places-node`;
      const bloodParent = `${harness.rootDir}/places-blood`;
      mkdirSync(nodeParent, { recursive: true });
      mkdirSync(bloodParent, { recursive: true });

      const made = await harness.callBoth(
        "places",
        "mkdir",
        { parent: nodeParent, name: "sandbox-dir" },
        { parent: bloodParent, name: "sandbox-dir" },
      );
      expect(made.argErrors).toEqual([]);
      expect(made.nodeResultErrors).toEqual([]);
      expect(made.bloodResultErrors).toEqual([]);
      expect(existsSync(`${nodeParent}/sandbox-dir`)).toBe(true);
      expect(existsSync(`${bloodParent}/sandbox-dir`)).toBe(true);

      // places.resolve + places.list + places.remember + places.importRecent
      const resolved = await harness.callBoth(
        "places",
        "resolve",
        { path: `${nodeParent}/sandbox-dir` },
        { path: `${bloodParent}/sandbox-dir` },
      );
      expect(resolved.argErrors).toEqual([]);
      expect(resolved.nodeResultErrors).toEqual([]);
      expect(resolved.bloodResultErrors).toEqual([]);
      expect(isRecord(resolved.blood) && resolved.blood.kind).toBe(
        isRecord(resolved.node) ? resolved.node.kind : undefined,
      );

      const listed = await harness.callBoth(
        "places",
        "list",
        { path: nodeParent },
        { path: bloodParent },
      );
      expect(listed.argErrors).toEqual([]);
      expect(listed.nodeResultErrors).toEqual([]);
      expect(listed.bloodResultErrors).toEqual([]);

      const remembered = await harness.callBoth(
        "places",
        "remember",
        { path: `${nodeParent}/sandbox-dir` },
        { path: `${bloodParent}/sandbox-dir` },
      );
      expect(remembered.argErrors).toEqual([]);
      expect(remembered.nodeResultErrors).toEqual([]);
      expect(remembered.bloodResultErrors).toEqual([]);

      const imported = await harness.callBoth("places", "importRecent", {});
      expect(imported.argErrors).toEqual([]);
      expect(imported.nodeResultErrors).toEqual([]);
      expect(imported.bloodResultErrors).toEqual([]);

      const searched = await harness.callBoth(
        "places",
        "search",
        { query: `${nodeParent}/sand`, limit: 10 },
        { query: `${bloodParent}/sand`, limit: 10 },
      );
      expect(searched.argErrors).toEqual([]);
      expect(searched.nodeResultErrors).toEqual([]);
      expect(searched.bloodResultErrors).toEqual([]);
      expect(
        isRecord(searched.node) && Array.isArray(searched.node.matches)
          ? searched.node.matches.length
          : 0,
      ).toBeGreaterThan(0);
      expect(
        isRecord(searched.blood) && Array.isArray(searched.blood.matches)
          ? searched.blood.matches.length
          : 0,
      ).toBeGreaterThan(0);

      // Refusals: invalid folder name & relative path
      const badMkdir = await harness.refuseBoth(
        "places",
        "mkdir",
        { parent: nodeParent, name: "../escape" },
        { parent: bloodParent, name: "../escape" },
      );
      expect(badMkdir.nodeErr).toBeInstanceOf(WireError);
      expect(badMkdir.bloodErr).toBeInstanceOf(WireError);

      const badResolve = await harness.refuseBoth("places", "resolve", {
        path: "relative/not-absolute",
      });
      expect(badResolve.nodeErr).toBeInstanceOf(WireError);
      expect(badResolve.bloodErr).toBeInstanceOf(WireError);

      // Restart & verify places state snapshot
      await harness.restartBoth();
      await waitForSection(harness, "places", "recent");
      const nodeRecent =
        harness.nodeWire?.state().targets.places?.sections.recent;
      const bloodRecent =
        harness.bloodWire?.state().targets.places?.sections.recent;
      expect(Array.isArray(nodeRecent) ? nodeRecent.length : 0).toBeGreaterThan(
        0,
      );
      expect(
        Array.isArray(bloodRecent) ? bloodRecent.length : 0,
      ).toBeGreaterThan(0);

      // W13-12 KNOWN DISCREPANCY (D-05): non-literal primary machine UUID in `machine` table.
      // Node-created DBs store a UUID primary machine id (`kind = 'primary'`), and Node's
      // `places.capabilities({ machineId })` & `runtimeProfiles.create({ machineId })` resolve
      // it as primary. Blood (`native/server/domain_places.blood:507` &
      // `domain_runtime_profiles.blood:609`) checks `machine_id == "primary"` literally, so
      // passing a real Node-style primary UUID fails with `offline` / `machine_offline`.
      const uuidHarness = await DifferentialHarness.create({
        seedDb: (db) => {
          db.prepare(
            "INSERT INTO machine (id, kind, name, status, os, created_at) VALUES ('mach-primary-uuid', 'primary', 'local', 'online', ?, ?)",
          ).run(process.platform, Date.now());
        },
      });
      activeHarnesses.push(uuidHarness);
      const uuidCaps = await uuidHarness.refuseBoth("places", "capabilities", {
        machineId: "mach-primary-uuid",
      });
      expect(uuidCaps.nodeErr).toBeNull();
      expect(uuidCaps.bloodErr).toBeInstanceOf(WireError);
      expect(uuidCaps.bloodErr?.problem?.code).toBe("offline");

      const uuidProf = await uuidHarness.refuseBoth(
        "runtimeProfiles",
        "create",
        {
          machineId: "mach-primary-uuid",
          runtime: "claude",
          label: "Primary UUID Account",
        },
      );
      expect(uuidProf.nodeErr).toBeNull();
      expect(uuidProf.bloodErr).toBeInstanceOf(WireError);
      expect(uuidProf.bloodErr?.problem?.code).toBe("machine_offline");
    }, 30_000);

    it("runtimeProfiles: CRUD, restricted/duplicate refusals, state snapshot, and restart", async () => {
      const harness = await DifferentialHarness.create();
      activeHarnesses.push(harness);

      const created = await harness.callBoth("runtimeProfiles", "create", {
        runtime: "claude",
        label: "Work Account",
        sharedHostAssets: false,
      });
      expect(created.argErrors).toEqual([]);
      expect(created.nodeResultErrors).toEqual([]);
      expect(created.bloodResultErrors).toEqual([]);
      expect(harness.normalize(created.blood)).toEqual(
        harness.normalize(created.node),
      );

      const nodeProfId = entityId(created.node, "profile");
      const bloodProfId = entityId(created.blood, "profile");

      // Duplicate label refusal
      const dupLabel = await harness.refuseBoth("runtimeProfiles", "create", {
        runtime: "claude",
        label: "work account",
      });
      expect(dupLabel.nodeErr).toBeInstanceOf(WireError);
      expect(dupLabel.bloodErr).toBeInstanceOf(WireError);
      expect(dupLabel.bloodErr?.problem?.code).toBe(
        dupLabel.nodeErr?.problem?.code,
      );

      // Restricted runtime refusal (ToS-excluded)
      const restricted = await harness.refuseBoth("runtimeProfiles", "create", {
        runtime: "antigravity",
        label: "Restricted",
      });
      expect(restricted.nodeErr).toBeInstanceOf(WireError);
      expect(restricted.bloodErr).toBeInstanceOf(WireError);
      expect(restricted.bloodErr?.problem?.code).toBe(
        restricted.nodeErr?.problem?.code,
      );

      // Update profile
      const updated = await harness.callBoth(
        "runtimeProfiles",
        "update",
        {
          profileId: nodeProfId,
          label: "Work Account v2",
          sharedHostAssets: true,
        },
        {
          profileId: bloodProfId,
          label: "Work Account v2",
          sharedHostAssets: true,
        },
      );
      expect(updated.argErrors).toEqual([]);
      expect(updated.nodeResultErrors).toEqual([]);
      expect(updated.bloodResultErrors).toEqual([]);
      expect(harness.normalize(updated.blood)).toEqual(
        harness.normalize(updated.node),
      );

      // Create second profile to persist, delete first
      await harness.callBoth("runtimeProfiles", "create", {
        runtime: "codex",
        label: "Persisted Profile",
      });
      const deleted = await harness.callBoth(
        "runtimeProfiles",
        "delete",
        { profileId: nodeProfId, force: true },
        { profileId: bloodProfId, force: true },
      );
      expect(deleted.argErrors).toEqual([]);
      expect(deleted.nodeResultErrors).toEqual([]);
      expect(deleted.bloodResultErrors).toEqual([]);
      // W13-12 KNOWN DISCREPANCY (D-01): `runtimeProfiles.delete` with `force: true`
      // Node runs native logout verification (`apps/host/src/runtime-profiles.ts:611-646`) and
      // honestly reports `{ credentialsCleared: false, cleanupStatus: "unverified" }` when no
      // native logout verifier exists. Blood (`native/server/domain_runtime_profiles.blood:884-886`)
      // skips native logout verification and returns `{ credentialsCleared: true, cleanupStatus: "cleared" }`
      // after removing the local directory. Pin both exact shapes here so any drift is caught.
      expect(deleted.node).toEqual({
        profileId: nodeProfId,
        credentialsCleared: false,
        cleanupStatus: "unverified",
      });
      expect(deleted.blood).toEqual({
        profileId: bloodProfId,
        credentialsCleared: true,
        cleanupStatus: "cleared",
      });

      // Refusal on unknown profile update
      const badUpd = await harness.refuseBoth("runtimeProfiles", "update", {
        profileId: "prof-does-not-exist",
        label: "Ghost",
      });
      expect(badUpd.nodeErr).toBeInstanceOf(WireError);
      expect(badUpd.bloodErr).toBeInstanceOf(WireError);

      await harness.restartBoth();
      await waitForSection(harness, "runtimeProfiles", "list");
      expect(
        harness.normalize(
          harness.bloodWire?.state().targets.runtimeProfiles?.sections,
        ),
      ).toEqual(
        harness.normalize(
          harness.nodeWire?.state().targets.runtimeProfiles?.sections,
        ),
      );
    }, 30_000);

    it("agents, projects, tasks, schedules: extended CRUD, dependencies, pause/resume, refusals, restart, and db-check", async () => {
      const harness = await DifferentialHarness.create();
      activeHarnesses.push(harness);

      // --- Agents: update, setDefault, delete guard, runtimes, resolveRuntime ---
      const ag1 = await harness.callBoth("agents", "create", {
        name: "Alpha",
        runtime: "claude",
      });
      const ag2 = await harness.callBoth("agents", "create", {
        name: "Beta",
        runtime: "claude",
      });
      const nodeAg1 = entityId(ag1.node, "agent");
      const bloodAg1 = entityId(ag1.blood, "agent");
      const nodeAg2 = entityId(ag2.node, "agent");
      const bloodAg2 = entityId(ag2.blood, "agent");

      const updAg = await harness.callBoth(
        "agents",
        "update",
        {
          agentId: nodeAg1,
          name: "Alpha Prime",
          instructions: "Be concise.",
          thinkingLevel: "high",
        },
        {
          agentId: bloodAg1,
          name: "Alpha Prime",
          instructions: "Be concise.",
          thinkingLevel: "high",
        },
      );
      expect(updAg.argErrors).toEqual([]);
      expect(updAg.nodeResultErrors).toEqual([]);
      expect(updAg.bloodResultErrors).toEqual([]);
      expect(harness.normalize(updAg.blood)).toEqual(
        harness.normalize(updAg.node),
      );

      // setDefault + delete refusal on default agent + switch default + delete
      await harness.callBoth(
        "agents",
        "setDefault",
        { agentId: nodeAg1 },
        { agentId: bloodAg1 },
      );
      const delDefaultRefused = await harness.refuseBoth(
        "agents",
        "delete",
        { agentId: nodeAg1 },
        { agentId: bloodAg1 },
      );
      expect(delDefaultRefused.nodeErr).toBeInstanceOf(WireError);
      expect(delDefaultRefused.bloodErr).toBeInstanceOf(WireError);

      await harness.callBoth(
        "agents",
        "setDefault",
        { agentId: nodeAg2 },
        { agentId: bloodAg2 },
      );
      const delAg1 = await harness.callBoth(
        "agents",
        "delete",
        { agentId: nodeAg1 },
        { agentId: bloodAg1 },
      );
      expect(delAg1.nodeResultErrors).toEqual([]);
      expect(delAg1.bloodResultErrors).toEqual([]);
      expect(harness.normalize(delAg1.blood)).toEqual(
        harness.normalize(delAg1.node),
      );

      // agents.runtimes & agents.resolveRuntime
      const rtList = await harness.callBoth("agents", "runtimes", {
        ids: true,
      });
      expect(rtList.argErrors).toEqual([]);
      expect(rtList.nodeResultErrors).toEqual([]);
      expect(rtList.bloodResultErrors).toEqual([]);

      const resolvedRt = await harness.callBoth("agents", "resolveRuntime", {
        runtime: "claude",
      });
      expect(resolvedRt.argErrors).toEqual([]);
      expect(resolvedRt.nodeResultErrors).toEqual([]);
      expect(resolvedRt.bloodResultErrors).toEqual([]);

      // --- Projects: update, addDirectory, removeDirectory, archive + delete ---
      const extraDir = `${harness.rootDir}/extra-dir`;
      const dropDir = `${harness.rootDir}/drop-dir`;
      mkdirSync(extraDir, { recursive: true });
      mkdirSync(dropDir, { recursive: true });

      const projMain = await harness.callBoth("projects", "create", {
        name: "CoreProj",
        path: harness.projectWorkDir,
      });
      const projDrop = await harness.callBoth("projects", "create", {
        name: "DropProj",
        path: dropDir,
      });
      const nodeProjMain = entityId(projMain.node, "project");
      const bloodProjMain = entityId(projMain.blood, "project");
      const nodeProjDrop = entityId(projDrop.node, "project");
      const bloodProjDrop = entityId(projDrop.blood, "project");

      const updProj = await harness.callBoth(
        "projects",
        "update",
        {
          projectId: nodeProjMain,
          name: "CoreProj v2",
          description: "Main differential project",
        },
        {
          projectId: bloodProjMain,
          name: "CoreProj v2",
          description: "Main differential project",
        },
      );
      expect(updProj.argErrors).toEqual([]);
      expect(updProj.nodeResultErrors).toEqual([]);
      expect(updProj.bloodResultErrors).toEqual([]);
      expect(harness.normalize(updProj.blood)).toEqual(
        harness.normalize(updProj.node),
      );

      // Project directory lifecycle: addDirectory -> setPrimaryDirectory -> restore primary -> removeDirectory
      const nodePrimaryDirId = projectPrimaryDirectoryId(projMain.node);
      const bloodPrimaryDirId = projectPrimaryDirectoryId(projMain.blood);

      const addedDir = await harness.callBoth(
        "projects",
        "addDirectory",
        { projectId: nodeProjMain, path: extraDir },
        { projectId: bloodProjMain, path: extraDir },
      );
      expect(addedDir.argErrors).toEqual([]);
      expect(addedDir.nodeResultErrors).toEqual([]);
      expect(addedDir.bloodResultErrors).toEqual([]);
      expect(harness.normalize(addedDir.blood)).toEqual(
        harness.normalize(addedDir.node),
      );
      const nodeExtraDirId = entityId(addedDir.node, "directory");
      const bloodExtraDirId = entityId(addedDir.blood, "directory");

      const setPrimaryExtra = await harness.callBoth(
        "projects",
        "setPrimaryDirectory",
        { projectId: nodeProjMain, directoryId: nodeExtraDirId },
        { projectId: bloodProjMain, directoryId: bloodExtraDirId },
      );
      expect(setPrimaryExtra.argErrors).toEqual([]);
      expect(setPrimaryExtra.nodeResultErrors).toEqual([]);
      expect(setPrimaryExtra.bloodResultErrors).toEqual([]);
      expect(harness.normalize(setPrimaryExtra.blood)).toEqual(
        harness.normalize(setPrimaryExtra.node),
      );

      await harness.callBoth(
        "projects",
        "setPrimaryDirectory",
        { projectId: nodeProjMain, directoryId: nodePrimaryDirId },
        { projectId: bloodProjMain, directoryId: bloodPrimaryDirId },
      );
      const removedDir = await harness.callBoth(
        "projects",
        "removeDirectory",
        { projectId: nodeProjMain, directoryId: nodeExtraDirId },
        { projectId: bloodProjMain, directoryId: bloodExtraDirId },
      );
      expect(removedDir.argErrors).toEqual([]);
      expect(removedDir.nodeResultErrors).toEqual([]);
      expect(removedDir.bloodResultErrors).toEqual([]);
      expect(harness.normalize(removedDir.blood)).toEqual(
        harness.normalize(removedDir.node),
      );

      // Active (unarchived) project cannot be deleted
      const delActiveProj = await harness.refuseBoth(
        "projects",
        "delete",
        { projectId: nodeProjDrop },
        { projectId: bloodProjDrop },
      );
      expect(delActiveProj.nodeErr).toBeInstanceOf(WireError);
      expect(delActiveProj.bloodErr).toBeInstanceOf(WireError);

      await harness.callBoth(
        "projects",
        "update",
        { projectId: nodeProjDrop, archived: true },
        { projectId: bloodProjDrop, archived: true },
      );
      const delArchivedProj = await harness.callBoth(
        "projects",
        "delete",
        { projectId: nodeProjDrop },
        { projectId: bloodProjDrop },
      );
      expect(delArchivedProj.nodeResultErrors).toEqual([]);
      expect(delArchivedProj.bloodResultErrors).toEqual([]);
      expect(harness.normalize(delArchivedProj.blood)).toEqual(
        harness.normalize(delArchivedProj.node),
      );

      // --- Tasks: update, addDependency, cycle refusal, removeDependency, archive/unarchive, delete ---
      const tasksCreated = await harness.callBoth(
        "tasks",
        "create",
        {
          projectId: nodeProjMain,
          tasks: [
            { title: "Task A", description: "First", assignee: nodeAg2 },
            { title: "Task B", description: "Second", assignee: nodeAg2 },
            { title: "Task C", description: "Delete me", assignee: nodeAg2 },
          ],
        },
        {
          projectId: bloodProjMain,
          tasks: [
            { title: "Task A", description: "First", assignee: bloodAg2 },
            { title: "Task B", description: "Second", assignee: bloodAg2 },
            { title: "Task C", description: "Delete me", assignee: bloodAg2 },
          ],
        },
      );
      const nodeT1 = taskIdAt(tasksCreated.node, 0);
      const nodeT2 = taskIdAt(tasksCreated.node, 1);
      const nodeT3 = taskIdAt(tasksCreated.node, 2);
      const bloodT1 = taskIdAt(tasksCreated.blood, 0);
      const bloodT2 = taskIdAt(tasksCreated.blood, 1);
      const bloodT3 = taskIdAt(tasksCreated.blood, 2);

      const updTask = await harness.callBoth(
        "tasks",
        "update",
        { taskId: nodeT1, title: "Task A Updated", pinned: true },
        { taskId: bloodT1, title: "Task A Updated", pinned: true },
      );
      expect(updTask.argErrors).toEqual([]);
      expect(updTask.nodeResultErrors).toEqual([]);
      expect(updTask.bloodResultErrors).toEqual([]);
      expect(harness.normalize(updTask.blood)).toEqual(
        harness.normalize(updTask.node),
      );

      const addDep = await harness.callBoth(
        "tasks",
        "addDependency",
        { taskId: nodeT2, dependsOn: nodeT1, requireDone: true },
        { taskId: bloodT2, dependsOn: bloodT1, requireDone: true },
      );
      expect(addDep.argErrors).toEqual([]);
      expect(addDep.nodeResultErrors).toEqual([]);
      expect(addDep.bloodResultErrors).toEqual([]);

      // Cycle dependency refusal
      const cycleDep = await harness.refuseBoth(
        "tasks",
        "addDependency",
        { taskId: nodeT1, dependsOn: nodeT2 },
        { taskId: bloodT1, dependsOn: bloodT2 },
      );
      expect(cycleDep.nodeErr).toBeInstanceOf(WireError);
      expect(cycleDep.bloodErr).toBeInstanceOf(WireError);

      const remDep = await harness.callBoth(
        "tasks",
        "removeDependency",
        { taskId: nodeT2, dependsOn: nodeT1 },
        { taskId: bloodT2, dependsOn: bloodT1 },
      );
      expect(remDep.argErrors).toEqual([]);
      expect(remDep.nodeResultErrors).toEqual([]);
      expect(remDep.bloodResultErrors).toEqual([]);

      // tasks.archive -> tasks.unarchive -> tasks.setSettings
      const archivedTask = await harness.callBoth(
        "tasks",
        "archive",
        { taskId: nodeT2 },
        { taskId: bloodT2 },
      );
      expect(archivedTask.argErrors).toEqual([]);
      expect(archivedTask.nodeResultErrors).toEqual([]);
      expect(archivedTask.bloodResultErrors).toEqual([]);
      expect(harness.normalize(archivedTask.blood)).toEqual(
        harness.normalize(archivedTask.node),
      );

      const unarchivedTask = await harness.callBoth(
        "tasks",
        "unarchive",
        { taskId: nodeT2 },
        { taskId: bloodT2 },
      );
      expect(unarchivedTask.argErrors).toEqual([]);
      expect(unarchivedTask.nodeResultErrors).toEqual([]);
      expect(unarchivedTask.bloodResultErrors).toEqual([]);
      expect(harness.normalize(unarchivedTask.blood)).toEqual(
        harness.normalize(unarchivedTask.node),
      );

      const taskSettings = await harness.callBoth("tasks", "setSettings", {
        autoApproveDrafts: true,
      });
      expect(taskSettings.argErrors).toEqual([]);
      expect(taskSettings.nodeResultErrors).toEqual([]);
      expect(taskSettings.bloodResultErrors).toEqual([]);
      expect(taskSettings.blood).toEqual(taskSettings.node);

      const delTask = await harness.callBoth(
        "tasks",
        "delete",
        { taskId: nodeT3 },
        { taskId: bloodT3 },
      );
      expect(delTask.argErrors).toEqual([]);
      expect(delTask.nodeResultErrors).toEqual([]);
      expect(delTask.bloodResultErrors).toEqual([]);

      // --- Schedules: update, pause, resume, runs, delete ---
      const sched = await harness.callBoth(
        "schedules",
        "create",
        {
          name: "Daily Sync",
          prompt: "Check repo",
          projectId: nodeProjMain,
          agentId: nodeAg2,
          cron: "0 9 * * *",
          timezone: "UTC",
        },
        {
          name: "Daily Sync",
          prompt: "Check repo",
          projectId: bloodProjMain,
          agentId: bloodAg2,
          cron: "0 9 * * *",
          timezone: "UTC",
        },
      );
      const nodeSchedId = entityId(sched.node, "schedule");
      const bloodSchedId = entityId(sched.blood, "schedule");

      const updSched = await harness.callBoth(
        "schedules",
        "update",
        {
          id: nodeSchedId,
          name: "Hourly Sync",
          cron: "0 * * * *",
        },
        {
          id: bloodSchedId,
          name: "Hourly Sync",
          cron: "0 * * * *",
        },
      );
      expect(updSched.argErrors).toEqual([]);
      expect(updSched.nodeResultErrors).toEqual([]);
      expect(updSched.bloodResultErrors).toEqual([]);
      expect(harness.normalize(updSched.blood)).toEqual(
        harness.normalize(updSched.node),
      );

      const paused = await harness.callBoth(
        "schedules",
        "pause",
        { id: nodeSchedId },
        { id: bloodSchedId },
      );
      expect(paused.nodeResultErrors).toEqual([]);
      expect(paused.bloodResultErrors).toEqual([]);
      expect(harness.normalize(paused.blood)).toEqual(
        harness.normalize(paused.node),
      );

      const resumed = await harness.callBoth(
        "schedules",
        "resume",
        { id: nodeSchedId },
        { id: bloodSchedId },
      );
      expect(resumed.nodeResultErrors).toEqual([]);
      expect(resumed.bloodResultErrors).toEqual([]);
      expect(harness.normalize(resumed.blood)).toEqual(
        harness.normalize(resumed.node),
      );

      const runs = await harness.callBoth(
        "schedules",
        "runs",
        { id: nodeSchedId },
        { id: bloodSchedId },
      );
      expect(runs.node).toEqual({ runs: [] });
      expect(runs.blood).toEqual({ runs: [] });

      // Invalid cron update refusal
      const badCronUpd = await harness.refuseBoth(
        "schedules",
        "update",
        { id: nodeSchedId, cron: "bad cron" },
        { id: bloodSchedId, cron: "bad cron" },
      );
      expect(badCronUpd.nodeErr).toBeInstanceOf(WireError);
      expect(badCronUpd.bloodErr).toBeInstanceOf(WireError);

      // Delete schedule
      const delSched = await harness.callBoth(
        "schedules",
        "delete",
        { id: nodeSchedId },
        { id: bloodSchedId },
      );
      expect(delSched.node).toEqual({ deleted: true });
      expect(delSched.blood).toEqual({ deleted: true });

      // Restart persistence + DB integrity check
      await harness.restartBoth();
      await harness.stopBoth();

      const nodeDb = `${harness.nodeDataDir}/yuki.sqlite`;
      const bloodDb = `${harness.bloodDataDir}/yuki.sqlite`;
      expect(harness.verifyDatabase(nodeDb).exitCode).toBe(0);
      expect(harness.verifyDatabase(bloodDb).exitCode).toBe(0);
      expect(
        queryRows(
          bloodDb,
          "SELECT number, title, pinned FROM task WHERE archived_at IS NULL ORDER BY number;",
        ),
      ).toEqual(
        queryRows(
          nodeDb,
          "SELECT number, title, pinned FROM task WHERE archived_at IS NULL ORDER BY number;",
        ),
      );
      expect(queryRows(bloodDb, "SELECT id FROM schedule;")).toEqual(
        queryRows(nodeDb, "SELECT id FROM schedule;"),
      );
    }, 45_000);
  },
);
