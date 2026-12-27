import { expectPresent } from "../../../test/expect-present";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import type { Runtime, SessionOptions } from "@botiverse/oar";
import type {
  AgentResults,
  RuntimeProfileResults,
  RuntimeProfileView,
  SubscriptionMachine,
} from "@yuki/client-contracts";
import { describe, expect, it } from "vitest";
import {
  CLAUDE,
  LOOKS,
  registryOf,
  runtimeOf,
  section,
  until,
  World,
} from "./world";

describe("runtime account profiles", () => {
  it("retains a running schedule's original account after its agent switches profiles", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const claude: Runtime = {
      ...runtimeOf("claude", async (turn) => {
        entered.resolve();
        await release.promise;
        turn.say("Done");
      }),
      credentials: {
        scope: "single_account",
        management: "native",
        signInPaste: "code",
        usageDirectoryEnv: "CLAUDE_CONFIG_DIR",
        env: [],
        stores: [],
      },
      logout: async () => ({ kind: "logged_out" }),
    };
    const world = await World.start({
      runtimes: registryOf(claude),
      timer: false,
    });
    try {
      const { profile } = await world.call<RuntimeProfileResults["create"]>(
        "runtimeProfiles",
        "create",
        { runtime: "claude", label: "Work", sharedHostAssets: false },
      );
      const { agent } = await world.call<AgentResults["create"]>(
        "agents",
        "create",
        { name: "Reviewer", runtime: "claude", profileId: profile.id },
      );
      const { project } = await world.project();
      const { schedule } = await world.call<{ schedule: { id: string } }>(
        "schedules",
        "create",
        {
          name: "Daily",
          prompt: "Check",
          projectId: project.id,
          agentId: agent.id,
          cron: "0 9 * * *",
          timezone: "UTC",
        },
      );
      const home = join(
        world.dataDir,
        "agent-profiles",
        "claude",
        profile.id,
        "home",
      );
      const run = world.call("schedules", "runNow", { id: schedule.id });
      const remove = async () =>
        world.call("runtimeProfiles", "delete", {
          profileId: profile.id,
        });
      try {
        await Promise.race([entered.promise, run]);
        await expect(lstat(home)).resolves.toBeDefined();
        await world.call("agents", "update", {
          agentId: agent.id,
          profileId: null,
        });
        await expect(remove()).rejects.toMatchObject({
          problem: { code: "profile_in_use" },
        });
        await expect(lstat(home)).resolves.toBeDefined();
      } finally {
        release.resolve();
        await run;
      }
      await expect(remove()).resolves.toMatchObject({ profileId: profile.id });
    } finally {
      await world.stop();
    }
  });

  it("creates isolated profiles, binds agents/runtime bindings, injects isolated env, scopes quotas, and cleans up while keeping history", async () => {
    const openedEnvs: Array<SessionOptions["env"] | undefined> = [];
    const loggedOutEnvs: Array<SessionOptions["env"] | undefined> = [];
    let disposedSessions = 0;

    const claude: Runtime = {
      ...CLAUDE,
      credentials: {
        scope: "single_account",
        management: "native",
        signInPaste: "code",
        usageDirectoryEnv: "CLAUDE_CONFIG_DIR",
        env: [],
        stores: [],
      },
      authStatus: async (_found, opts) => ({
        kind: "logged_in",
        source: "cli",
        account: {
          email:
            opts?.env?.CLAUDE_CONFIG_DIR !== undefined &&
            opts?.env?.CLAUDE_CONFIG_DIR !== null &&
            opts?.env?.CLAUDE_CONFIG_DIR !== ""
              ? "work@example.invalid"
              : "default@example.invalid",
          plan:
            opts?.env?.CLAUDE_CONFIG_DIR !== undefined &&
            opts?.env?.CLAUDE_CONFIG_DIR !== null &&
            opts?.env?.CLAUDE_CONFIG_DIR !== ""
              ? "max"
              : "pro",
        },
      }),
      accountUsage: async (_found, opts) => ({
        kind: "available",
        rateLimited: false,
        plan:
          opts?.env?.CLAUDE_CONFIG_DIR !== undefined &&
          opts?.env?.CLAUDE_CONFIG_DIR !== null &&
          opts?.env?.CLAUDE_CONFIG_DIR !== ""
            ? "max"
            : "pro",
        windows: [
          {
            label: "5h",
            usedRatio:
              opts?.env?.CLAUDE_CONFIG_DIR !== undefined &&
              opts?.env?.CLAUDE_CONFIG_DIR !== null &&
              opts?.env?.CLAUDE_CONFIG_DIR !== ""
                ? 0.72
                : 0.15,
            durationMs: 18_000_000,
          },
        ],
      }),
      logout: async (_found, opts) => {
        loggedOutEnvs.push(opts?.env);
        return { kind: "logged_out" };
      },
      session: async (installation, options) => {
        openedEnvs.push(options.env);
        const session = await CLAUDE.session(installation, options);
        const origDispose = session.dispose.bind(session);
        return {
          ...session,
          dispose: async () => {
            disposedSessions += 1;
            origDispose();
          },
        };
      },
    };

    const codexBase = runtimeOf("codex", LOOKS, "Codex");
    const codex: Runtime = {
      ...codexBase,
      credentials: {
        scope: "single_account",
        management: "native",
        signInPaste: "none",
        usageDirectoryEnv: "CODEX_HOME",
        env: [],
        stores: [],
      },
      accountUsage: async (_found, opts) => ({
        kind: "available",
        rateLimited: false,
        windows: [
          {
            label: "5h",
            usedRatio:
              opts?.env?.CODEX_HOME !== undefined &&
              opts?.env?.CODEX_HOME !== null &&
              opts?.env?.CODEX_HOME !== ""
                ? 0.44
                : 0.08,
            durationMs: 18_000_000,
          },
        ],
      }),
    };

    const world = await World.start({ runtimes: registryOf(claude, codex) });
    try {
      world.client.wire.subscribe("runtimeProfiles");
      // ToS-restricted runtimes are refused explicitly.
      await expect(
        world.call("runtimeProfiles", "create", {
          runtime: "antigravity",
          label: "Second",
        }),
      ).rejects.toThrow(/Terms of Service/iu);

      // Create an isolated Claude profile.
      const created = (await world.call("runtimeProfiles", "create", {
        runtime: "claude",
        label: "Work",
        sharedHostAssets: false,
      })) as RuntimeProfileResults["create"];
      expect(created.profile.label).toBe("Work");
      expect(created.profile.runtime).toBe("claude");
      expect(created.profile.sharedHostAssets).toBe(false);

      // Duplicate label on same machine+runtime is rejected.
      await expect(
        world.call("runtimeProfiles", "create", {
          runtime: "claude",
          label: "work",
        }),
      ).rejects.toThrow(/already exists/iu);

      // Published on `runtimeProfiles.list` without credentials or paths.
      await until(
        () =>
          (
            section<RuntimeProfileView[]>(
              world.client,
              "runtimeProfiles",
              "list",
            ) ?? []
          ).some((p) => p.id === created.profile.id),
        "runtimeProfiles list to include created profile",
      );
      const list = expectPresent(
        section<RuntimeProfileView[]>(world.client, "runtimeProfiles", "list"),
      );
      expect(JSON.stringify(list)).not.toContain(world.dataDir);

      // Rename + toggle sharedHostAssets.
      const updated = (await world.call("runtimeProfiles", "update", {
        profileId: created.profile.id,
        label: "Work Pro",
        sharedHostAssets: true,
      })) as RuntimeProfileResults["update"];
      expect(updated.profile.label).toBe("Work Pro");
      expect(updated.profile.sharedHostAssets).toBe(true);

      // Per-profile runtimeAccount returns isolated auth & usage, never default's.
      const defaultAcct = (await world.call("agents", "runtimeAccount", {
        runtime: "claude",
      })) as AgentResults["runtimeAccount"];
      const workAcct = (await world.call("agents", "runtimeAccount", {
        runtime: "claude",
        profileId: created.profile.id,
      })) as AgentResults["runtimeAccount"];
      expect(defaultAcct.account.auth).toMatchObject({
        email: "default@example.invalid",
        plan: "pro",
      });
      expect(workAcct.account.auth).toMatchObject({
        email: "work@example.invalid",
        plan: "max",
      });
      expect(workAcct.account.usage).toMatchObject({
        kind: "available",
        windows: [{ label: "5h", usedRatio: 0.72 }],
      });

      // Subscription target tracks default and isolated profile quotas independently.
      const primaryId = created.profile.machineId;
      const refreshed = (await world.call("subscription", "refresh", {
        machineId: primaryId,
        force: true,
      })) as SubscriptionMachine;
      const defaultClaudeSub = refreshed.readings.find(
        (r) => r.source === "claude",
      );
      const workClaudeSub = refreshed.profileReadings?.find(
        (r) => r.profileId === created.profile.id,
      );
      expect(defaultClaudeSub?.pools[0]?.windows[0]?.usedRatio).toBe(0.15);
      expect(workClaudeSub?.profileLabel).toBe("Work Pro");
      expect(workClaudeSub?.pools[0]?.windows[0]?.usedRatio).toBe(0.72);

      // Cross-runtime profile binding is rejected.
      await expect(
        world.call("agents", "resolveRuntime", {
          runtime: "codex",
          profileId: created.profile.id,
        }),
      ).rejects.toThrow(/does not match/iu);

      // Resolve a runtime configuration bound to the isolated profile and run a real turn.
      const resolved = (await world.call("agents", "resolveRuntime", {
        runtime: "claude",
        profileId: created.profile.id,
      })) as AgentResults["resolveRuntime"];
      expect(resolved.agent.profileId).toBe(created.profile.id);
      expect(resolved.agent.name).toContain("Work Pro");

      // Re-resolving the same tuple reuses the same runtime-only agent; default profile gets a separate one.
      const defaultResolved = (await world.call("agents", "resolveRuntime", {
        runtime: "claude",
      })) as AgentResults["resolveRuntime"];
      expect(defaultResolved.agent.id).not.toBe(resolved.agent.id);
      expect(defaultResolved.agent.profileId).toBeUndefined();

      // Send a message with the isolated agent and verify CLAUDE_CONFIG_DIR injection + OAuth scrubbing.
      const project = await world.project();
      const conv = await world.conversation(project.project.id, [
        resolved.agent.id,
      ]);
      const sent = await world.send({
        conversationId: conv.id,
        text: "hello isolated",
      });
      await world.settled(conv.id, expectPresent(sent.replies[0]).id, "done");
      const expectedHome = join(
        world.dataDir,
        "agent-profiles",
        "claude",
        created.profile.id,
        "home",
      );
      expect(openedEnvs.at(-1)?.CLAUDE_CONFIG_DIR).toBe(expectedHome);
      expect(openedEnvs.at(-1)?.CLAUDE_CODE_OAUTH_TOKEN).toBeNull();

      // Named agent bound to profile blocks deletion until switched or removed.
      const named = (await world.call("agents", "create", {
        name: "Work Reviewer",
        runtime: "claude",
        profileId: created.profile.id,
      })) as AgentResults["create"];
      await expect(
        world.call("runtimeProfiles", "delete", {
          profileId: created.profile.id,
        }),
      ).rejects.toThrow(/Work Reviewer/u);

      // Switch named agent back to host default -> profile deletion releases the idle
      // live session first, logs out, wipes home, and preserves chat history!
      await world.call("agents", "update", {
        agentId: named.agent.id,
        profileId: null,
      });
      const disposedBeforeDelete = disposedSessions;
      const deleted = (await world.call("runtimeProfiles", "delete", {
        profileId: created.profile.id,
      })) as RuntimeProfileResults["delete"];
      expect(deleted).toEqual({
        profileId: created.profile.id,
        credentialsCleared: true,
        cleanupStatus: "cleared",
      });
      expect(disposedSessions).toBeGreaterThan(disposedBeforeDelete);
      expect(loggedOutEnvs.at(-1)?.CLAUDE_CONFIG_DIR).toBe(expectedHome);
      await expect(lstat(expectedHome)).rejects.toMatchObject({
        code: "ENOENT",
      });

      // Historical conversation messages remain intact after deleting the profile.
      const history = await world.call("conversations", "history", {
        conversationId: conv.id,
      });
      expect(JSON.stringify(history)).toContain("hello isolated");

      // Trying to send another message on the removed profile fails closed (never falls back to host default).
      const envCountBeforeRetry = openedEnvs.length;
      const afterDeleteSend = await world.send({
        conversationId: conv.id,
        text: "should fail closed",
      });
      const failedReply = await world.settled(
        conv.id,
        expectPresent(afterDeleteSend.replies[0]).id,
        "failed",
      );
      expect(JSON.stringify(failedReply)).toMatch(/removed/iu);
      expect(openedEnvs.length).toBe(envCountBeforeRetry);
    } finally {
      await world.stop();
    }
  });

  it("reports usage_unsupported for isolated profiles when a runtime lacks usageDirectoryEnv without leaking default quota", async () => {
    let usageCalls = 0;
    const claudeWithoutDirUsage: Runtime = {
      ...CLAUDE,
      credentials: {
        scope: "single_account",
        management: "native",
        signInPaste: "code",
        env: [],
        stores: [],
      },
      accountUsage: async () => {
        usageCalls += 1;
        return {
          kind: "available",
          rateLimited: false,
          windows: [{ label: "5h", usedRatio: 0.91, durationMs: 18_000_000 }],
        };
      },
    };
    const world = await World.start({
      runtimes: registryOf(claudeWithoutDirUsage),
    });
    try {
      const created = (await world.call("runtimeProfiles", "create", {
        runtime: "claude",
        label: "Secondary",
      })) as RuntimeProfileResults["create"];
      const primaryId = created.profile.machineId;
      const refreshed = (await world.call("subscription", "refresh", {
        machineId: primaryId,
        source: "claude",
        profileId: created.profile.id,
        force: true,
      })) as SubscriptionMachine;
      const reading = refreshed.profileReadings?.find(
        (r) => r.profileId === created.profile.id,
      );
      expect(reading?.status).toBe("unavailable");
      expect(reading?.reason).toBe("usage_unsupported");
      expect(reading?.pools).toEqual([]);
      expect(usageCalls).toBe(0);
    } finally {
      await world.stop();
    }
  });

  it("preserves profileId through same-machine worker dispatch and serializes concurrent profile creation/updates/deletion", async () => {
    let releaseLogout!: () => void;
    let logoutStarted!: () => void;
    const logoutStartedPromise = new Promise<void>((resolve) => {
      logoutStarted = resolve;
    });
    const logoutGate = new Promise<void>((resolve) => {
      releaseLogout = resolve;
    });
    let failLogout = false;

    const claude: Runtime = {
      ...CLAUDE,
      logout: async () => {
        logoutStarted();
        await logoutGate;
        return failLogout
          ? { kind: "failed", reason: "process_failed" }
          : { kind: "logged_out" };
      },
    };

    const world = await World.start({ runtimes: registryOf(claude) });
    try {
      // 1. Concurrent case-insensitive duplicate creation allows only one winner.
      const [first, second] = await Promise.allSettled([
        world.call("runtimeProfiles", "create", {
          runtime: "claude",
          label: "Work",
        }),
        world.call("runtimeProfiles", "create", {
          runtime: "claude",
          label: "work",
        }),
      ]);
      const fulfilled = [first, second].filter(
        (r): r is PromiseFulfilledResult<RuntimeProfileResults["create"]> =>
          r.status === "fulfilled",
      );
      const rejected = [first, second].filter((r) => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      const profileId = expectPresent(fulfilled[0]).value.profile.id;

      // 2. Concurrent rename + sharedHostAssets toggle preserves both changes.
      await Promise.all([
        world.call("runtimeProfiles", "update", {
          profileId,
          label: "Work Renamed",
        }),
        world.call("runtimeProfiles", "update", {
          profileId,
          sharedHostAssets: true,
        }),
      ]);
      world.client.wire.subscribe("runtimeProfiles");
      await until(
        () =>
          section<RuntimeProfileView[]>(
            world.client,
            "runtimeProfiles",
            "list",
          )?.some(
            (p) =>
              p.id === profileId &&
              p.label === "Work Renamed" &&
              p.sharedHostAssets === true,
          ) === true,
        "concurrent update both applied",
      );

      // 3. Same-machine worker dispatch via resolveExecutorSpec preserves profileId,
      // while switching runtimes or machines never carries an isolated profile across.
      const bound = (await world.call("agents", "resolveRuntime", {
        runtime: "claude",
        profileId,
      })) as AgentResults["resolveRuntime"];
      expect(bound.agent.profileId).toBe(profileId);
      const { resolveExecutorSpec } = await import(
        "../src/tasks/worker-runtime"
      );
      const resolvedCalls: unknown[] = [];
      const fakeBindings = {
        has: () => true,
        resolve: async (input: unknown) => {
          resolvedCalls.push(input);
          return { id: bound.agent.id };
        },
      } as never;
      await resolveExecutorSpec(
        fakeBindings,
        {},
        {
          runtime: "claude",
          model: null,
          thinkingLevel: null,
          profileId,
        },
        bound.agent.machineId ?? "primary",
        true,
      );
      expect(resolvedCalls.at(-1)).toMatchObject({
        runtime: "claude",
        profileId,
      });
      await resolveExecutorSpec(
        fakeBindings,
        { runtime: "codex" },
        {
          runtime: "claude",
          model: null,
          thinkingLevel: null,
          profileId,
        },
        bound.agent.machineId ?? "primary",
        true,
      );
      expect(
        (resolvedCalls.at(-1) as { profileId?: string }).profileId,
      ).toBeUndefined();

      // 4. Delete in progress immediately blocks new agent bindings (`profile_deleting`).
      failLogout = true;
      const deletePromise = world.call<RuntimeProfileResults["delete"]>(
        "runtimeProfiles",
        "delete",
        { profileId },
      );
      await logoutStartedPromise;
      await expect(
        world.call("agents", "create", {
          name: "Race Agent",
          runtime: "claude",
          profileId,
        }),
      ).rejects.toThrow(/unknown|removed|deleting|No account profile/iu);

      releaseLogout();
      const failedDelete = await deletePromise;
      expect(failedDelete).toEqual({
        profileId,
        credentialsCleared: false,
        cleanupStatus: "failed",
      });

      // Profile remains visible with cleanupState="failed" until force-deleted.
      await until(
        () =>
          section<RuntimeProfileView[]>(
            world.client,
            "runtimeProfiles",
            "list",
          )?.some((p) => p.id === profileId && p.cleanupState === "failed") ===
          true,
        "cleanupState failed visible for retry",
      );
      const forced = await world.call<RuntimeProfileResults["delete"]>(
        "runtimeProfiles",
        "delete",
        { profileId, force: true },
      );
      expect(forced).toEqual({
        profileId,
        credentialsCleared: false,
        cleanupStatus: "failed",
      });
      await until(
        () =>
          section<RuntimeProfileView[]>(
            world.client,
            "runtimeProfiles",
            "list",
          )?.some((p) => p.id === profileId) === false,
        "force-deleted profile removed from list",
      );
    } finally {
      await world.stop();
    }
  });
});
