// The host plugin platform's manager — REAL code: apps/host/src/plugins/manager.ts
// (`HostPluginManager`), with `Args` and `Refusal` from packages/host-core/src/{args,refusal}.ts. The manager is loaded
// from `.scratch/plugins/`, which run.mjs builds from the current source before every run: a copy that
// differs from the original in one import path. It loads the production argument readers directly
// because the wire registration module also loads node:crypto, which the checker cannot import.
//
// What is modeled here rather than checked: the plugins. Two stand-ins are registered, built the way
// the repository's own tests build them (host-plugins-suite.test.ts, memory-log-plugin.test.ts):
//   - `s` activates synchronously and registers, in order, a tracked disposer, an action with a
//     slash name, and a domain-event listener;
//   - `a` registers the same three things and then returns a promise the model settles by an action,
//     which is what makes "its activation is still pending" overlap with everything else.
// The wire, workspace and review-session services are absent; nothing here needs them.
//
// The rules under test are the ones manager.ts and ADR-0011 state:
//   - disabling a plugin runs every disposer it registered, in reverse order, before `deactivate()`;
//   - a plugin is enabled only once its activation has completed, and a synchronous one is enabled
//     before `enable()` even returns its promise (when nothing else is queued for it);
//   - a disabled plugin exposes no action or slash name, hears no event, and its actions are refused;
//   - a failed activation rolls back what it registered and leaves the plugin disabled;
//   - no call to the manager is left unanswered.
import type {
  HostPlugin,
  HostPluginContext,
} from "../../../apps/host/src/plugins/types";
import { HostPluginManager } from "../.scratch/plugins/manager.ts";

type Plugin = "s" | "a";
const PLUGINS: readonly Plugin[] = ["s", "a"];
/** The disposers the stand-ins log, in the order they register them. */
const REGISTRATION_ORDER = ["tracked", "action"];
/** The same, the way a disable runs them: last registered first. */
const DISPOSAL_ORDER = ["action", "tracked"];
/** The same the other way round: the line just before `deactivate`, then the one before it. */
const NEAREST_FIRST = ["tracked", "action"];

/** What the stand-in plugins did, in order: `<plugin>:<what>`. */
let log: string[] = [];
let calls = 0;
/** What each call to the manager answered: `null` while pending. */
let answers: (string | null)[] = [];
/** What each call should answer, read from the manager's own state as the call is made. */
let expected: string[] = [];
/** Calls on each plugin that have not answered yet. */
let pendingOn: Record<Plugin, number> = { s: 0, a: 0 };
/** Shutdown seals new activations immediately and drains previously requested work. */
let stopping = false;
let stopped = false;
/** The pending activation of `a`, if any. */
let gate: { resolve: () => void; reject: (error: Error) => void } | null = null;
/**
 * The calls still unanswered that enable `a`, oldest first. The one whose activation is pending is the
 * oldest: calls on one plugin run one at a time, in order.
 */
let waitingEnables: number[] = [];
/** Domain events the stand-ins were sent, and how many they should have been sent. */
let events = 0;
let expectedEvents = 0;
/** Enabling the synchronous plugin with nothing queued for it must take effect before `enable()` returns. */
let expectedAtOnce = 0;
let enabledAtOnce = 0;

const warn = (_line: string): void => undefined;
const manager = new HostPluginManager({ dataDir: "/unused", warn });

const standIn = (p: Plugin): HostPlugin => ({
  manifest: {
    id: p,
    name: p,
    version: "0",
    description: p,
    capabilities: ["ui:actions", "events:read"],
  },
  activate: (ctx: HostPluginContext): void | Promise<void> => {
    log.push(`${p}:activate`);
    ctx.track(() => {
      log.push(`${p}:dispose:tracked`);
    });
    const off = ctx.registerAction({
      id: `act.${p}`,
      label: p,
      slots: [],
      slash: p,
      run: () => ({ ok: true, kind: "notice" }),
    });
    ctx.track(() => {
      log.push(`${p}:dispose:action`);
      off();
    });
    ctx.onDomainEvent(() => {
      events += 1;
    });
    if (p === "a") {
      return new Promise<void>((resolve, reject) => {
        gate = { resolve, reject };
      });
    }
  },
  deactivate: (): void => {
    log.push(`${p}:deactivate`);
  },
});

for (const p of PLUGINS) {
  manager.register(standIn(p));
}

/** Returns the call's position in `answers`, or -1 when the bound stopped it. */
const call = (
  p: Plugin | "all",
  answer: string,
  start: () => Promise<unknown>,
): number => {
  if (calls >= 4) {
    return -1;
  }
  calls += 1;
  const at = answers.length;
  answers.push(null);
  expected.push(answer);
  if (p !== "all") {
    pendingOn[p] += 1;
  }
  void start().then(
    () => {
      answers[at] = "ok";
      if (p !== "all") {
        pendingOn[p] -= 1;
      }
      waitingEnables = waitingEnables.filter((held) => held !== at);
    },
    // A `Refusal` keeps its stable code under `problem`.
    (error: { problem?: { code?: string } }) => {
      answers[at] = error?.problem?.code ?? "failed";
      if (p !== "all") {
        pendingOn[p] -= 1;
      }
      waitingEnables = waitingEnables.filter((held) => held !== at);
    },
  );
  return at;
};

const enable = (p: Plugin): void => {
  if (calls >= 4) {
    return;
  }
  if (stopping) {
    call(p, "plugin_manager_stopped", () => manager.enable(p));
    return;
  }
  const atOnce = p === "s" && pendingOn.s === 0 && !manager.isEnabled("s");
  if (atOnce) {
    expectedAtOnce += 1;
  }
  const at = call(p, "ok", () => manager.enable(p));
  if (p === "a" && at >= 0) {
    waitingEnables = [...waitingEnables, at];
  }
  if (atOnce && manager.isEnabled("s")) {
    enabledAtOnce += 1;
  }
};

const disable = (p: Plugin): void => {
  call(p, "ok", () => manager.disable(p));
};

export const enableSync = (): void => {
  enable("s");
};
export const enableAsync = (): void => {
  enable("a");
};
export const disableSync = (): void => {
  disable("s");
};
export const disableAsync = (): void => {
  disable("a");
};

/** The pending activation of `a` completes, or fails after having registered its things. */
export const activationSettles = (ok: boolean) => {
  if (gate === null) {
    return;
  }
  const held = gate;
  gate = null;
  if (ok) {
    held.resolve();
    return;
  }
  log.push("a:failed");
  // `enable()` answers a failed activation with the failure rather than `ok`.
  expected[waitingEnables[0]] = "failed";
  held.reject(new Error("activation failed"));
};

export const invoke = (p: Plugin) =>
  call(p, manager.isEnabled(p) ? "ok" : "plugin_action_unavailable", () =>
    manager.invokeAction(`act.${p}`),
  );

// Pending registrations are private until activation commits.
export const runSlash = (p: Plugin) =>
  call(p, manager.isEnabled(p) ? "ok" : "unknown_plugin_slash", () =>
    manager.runSlash(`/${p}`),
  );

export const hostEmits = (): void => {
  if (calls >= 4) {
    return;
  }
  calls += 1;
  expectedEvents += PLUGINS.filter((p) => manager.isEnabled(p)).length;
  manager.emitDomainEvent({
    kind: "task:status_changed",
    taskId: "t",
    status: "done",
    at: calls,
  });
};

export const hostStops = (): void => {
  if (calls >= 4) {
    return;
  }
  stopping = true;
  call("all", "ok", async () => {
    await manager.stop();
    stopped = true;
  });
};

export const stoppedHostHasNoActivePlugins = (): boolean =>
  !stopped || PLUGINS.every((p) => !manager.isEnabled(p));

const rolledBack = (at: number): boolean =>
  DISPOSAL_ORDER.every(
    (what, forward) => log[at + 1 + forward] === `a:dispose:${what}`,
  );

/** Every deactivation is preceded by that plugin's disposers running in reverse registration order. */
export const disposersRunInReverseOrderFirst = () =>
  log.every((line, at) => {
    if (!line.endsWith(":deactivate")) {
      return true;
    }
    const p = line.slice(0, 1);
    return NEAREST_FIRST.every(
      (what, back) => log[at - 1 - back] === `${p}:dispose:${what}`,
    );
  });

/** A failed activation runs all of its disposers too, in reverse order, and is never deactivated. */
export const failedActivationsRollBack = () =>
  log.every(
    (line, at) =>
      line !== "a:failed" ||
      (rolledBack(at) &&
        log[at + REGISTRATION_ORDER.length + 1] !== "a:deactivate"),
  );

/** A plugin is enabled only once its activation has completed. */
export const enabledOnlyAfterActivation = () =>
  gate === null || !manager.isEnabled("a");

/** Enabling the synchronous plugin with nothing queued for it takes effect before `enable()` returns. */
export const syncPluginIsEnabledAtOnce = () => enabledAtOnce === expectedAtOnce;

/** Every action and slash name a caller can see belongs to an enabled plugin. */
export const nothingExposedWhileDisabled = () =>
  manager.listActions().every((action) => manager.isEnabled(action.pluginId)) &&
  PLUGINS.every((p) => !manager.slashNames().has(p) || manager.isEnabled(p));

/** A disabled plugin hears no domain event. */
export const disabledPluginsHearNothing = () => events === expectedEvents;

/** Every call answered what the manager's own state said it should. */
export const callsAnswerAsExpected = () =>
  answers.every((answer, at) => answer === null || answer === expected[at]);

/** Once no activation is pending, no call to the manager is left unanswered. */
export const noCallLeftHanging = () =>
  gate !== null || answers.every((answer) => answer !== null);

/** An enabled plugin has one completed activation more than deactivations; a disabled one has as many of each. */
const times = (p: Plugin, what: string): number =>
  log.filter((line) => line === `${p}:${what}`).length;
export const enabledMeansActivated = () =>
  PLUGINS.every((p) => {
    const completed = times(p, "activate") - times(p, "failed");
    return manager.isEnabled(p)
      ? completed === times(p, "deactivate") + 1
      : completed >= times(p, "deactivate");
  });

/** While an activation is pending, nothing of that plugin is visible yet. */
export const pendingPluginIsInvisible = () =>
  gate === null ||
  (manager.listActions().every((action) => action.pluginId !== "a") &&
    !manager.slashNames().has("a"));
