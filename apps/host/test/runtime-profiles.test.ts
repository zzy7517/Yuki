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
          email: opts?.env?.CLAUDE_CONFIG_DIR
            ? "work@example.invalid"
            : "default@example.invalid",
          plan: opts?.env?.CLAUDE_CONFIG_DIR ? "max" : "pro",
        },
      }),
      accountUsage: async (_found, opts) => ({
        kind: "available",
        rateLimited: false,
        plan: opts?.env?.CLAUDE_CONFIG_DIR ? "max" : "pro",
        windows: [
          {
            label: "5h",
            usedRatio: opts?.env?.CLAUDE_CONFIG_DIR ? 0.72 : 0.15,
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
            return await origDispose();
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
            usedRatio: opts?.env?.CODEX_HOME ? 0.44 : 0.08,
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
      ).rejects.toThrow(/Terms of Service/i);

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
      ).rejects.toThrow(/already exists/i);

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
      const list = section<RuntimeProfileView[]>(
        world.client,
        "runtimeProfiles",
        "list",
      )!;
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
      ).rejects.toThrow(/does not match/i);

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
      await world.settled(conv.id, sent.replies[0]!.id, "done");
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
      ).rejects.toThrow(/Work Reviewer/);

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
        afterDeleteSend.replies[0]!.id,
        "failed",
      );
      expect(JSON.stringify(failedReply)).toMatch(/removed/i);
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
});
