// Replays V4 (stuck agent control) of docs/tla-ts-findings.md.
// Lead 1 (survey L3a): a human takeover that starts while an agent command is in flight, the
// command completes, then the node rejects the takeover -> the rollback restores the OLD "agent"
// snapshot. Real code: TaskBrowsers.executeCommand / control / #applyControl / #mergeNodeState and
// the real createSshBrowserNode adapter. Fake: the daemon's answers (held, then released), and
// socket 1, which is subscribed to the tab's wire target (what a client would receive).
import { Refusal } from "../../../../packages/host-core/src/wire.ts";
import { browserEventTarget } from "../../../../packages/client-contracts/src/index.ts";
import {
  actionResult,
  flush,
  makeFakeDaemon,
  makeHarness,
  makeState,
  outcome,
  type AnyRecord,
} from "./_fakes.mts";

const OWNER = "task-a";
const READ_ONLY = new Set([
  "snapshot",
  "screenshot",
  "console",
  "network",
  "control",
  "setViewport",
  "readDownload",
  "discardDownload",
  "evaluate",
]);

type Harness = ReturnType<typeof makeHarness>;
type Gate = ReturnType<typeof Promise.withResolvers<AnyRecord>>;

interface Scene {
  h: Harness;
  daemon: ReturnType<typeof makeFakeDaemon>;
  id: string;
  page: { url: string; title: string };
  clickGates: Gate[];
  controlGate: Gate;
}

/** A daemon that answers like a real one: mutating commands answer `action` with the page's state. */
async function scene(limits?: AnyRecord): Promise<Scene> {
  const h = makeHarness(limits !== undefined ? { limits } : {});
  const page = { url: "https://example.com", title: "Example" };
  const clickGates: Gate[] = [
    Promise.withResolvers<AnyRecord>(),
    Promise.withResolvers<AnyRecord>(),
  ];
  let clicksSeen = 0;
  const controlGate = Promise.withResolvers<AnyRecord>();
  const daemon = makeFakeDaemon({
    machineId: "mach-a",
    label: "Mac",
    handlers: {
      "browser.command": (params): Promise<AnyRecord> | AnyRecord => {
        const kind = String(params.command.kind);
        if (kind === "click") {
          // The first two clicks are held until the script releases them.
          const gate = clickGates[clicksSeen];
          clicksSeen += 1;
          return gate !== undefined
            ? gate.promise
            : actionResult(makeState(String(params.browserId), page));
        }
        if (kind === "control") {
          return controlGate.promise;
        }
        return READ_ONLY.has(kind)
          ? { kind: "evaluate", value: 1 }
          : actionResult(makeState(String(params.browserId), page));
      },
    },
  });
  h.browsers.registerSshNode(daemon.rpc);
  const { browser } = await h.browsers.open(OWNER, undefined, {
    url: page.url,
  });
  const id = browser.browserId as string;
  h.wire.subscribe(1, browserEventTarget(id));
  h.trace.length = 0;
  return { h, daemon, id, page, clickGates, controlGate };
}

/** What a caller sees: `browsers.list()` for the workspace, after every microtask has run. */
async function show(s: Scene, step: string): Promise<void> {
  await flush();
  const { browsers } = await s.h.browsers.list(OWNER, undefined);
  const text = browsers
    .map(
      (b) =>
        `${b.browserId}: control=${b.control}${b.activeAgentLabel !== undefined ? ` label=${b.activeAgentLabel}` : ""} url=${b.url} title=${b.title}`,
    )
    .join(" | ");
  console.log(`${step.padEnd(46)} list() -> [${text}]`);
  if (s.h.trace.length > 0) {
    console.log(
      `${"   wire -> socket 1:".padEnd(46)} ${JSON.stringify(s.h.trace.splice(0))}`,
    );
  }
}

async function surveySequence(
  s: Scene,
  log: (line: string) => void,
): Promise<void> {
  const { h, id } = s;
  s.h.clock.set(1_700_000_000_000);
  await show(s, "0. after open");
  // (1) an agent click is in flight
  const click = h.browsers.executeCommand(
    OWNER,
    undefined,
    id,
    { kind: "click", x: 10, y: 10 },
    { actor: "agent", agentLabel: "Worker" },
  );
  await show(s, "(1) agent click in flight");
  // (2) a human takes over while the click is still in flight
  const takeover = h.browsers.control(OWNER, undefined, id, {
    kind: "takeover",
  });
  await show(s, "(2) takeover started; node has not answered");
  log(`   daemon was asked: ${JSON.stringify(s.daemon.requests)}`);
  // (3) the click completes; the daemon reports where the page is now (it never saw a takeover)
  s.page.url = "https://example.com/after-click";
  s.page.title = "After click";
  s.clickGates[0]!.resolve(actionResult(makeState(id, s.page)));
  log(`(3) click settles: ${await outcome(click)}`);
  s.h.clock.set(1_700_000_000_001);
  await show(s, "(3) after the click completed");
  // (4) the node rejects the takeover (here: the command timed out, as a client node or an SSH
  //     RPC reports it)
  s.controlGate.reject(
    new Refusal(
      "browser_timeout",
      'Client browser node "n" timed out executing "control"',
    ),
  );
  log(`(4) takeover settles: ${await outcome(takeover)}`);
  s.h.clock.set(1_700_000_000_002);
  await show(s, "(4) after the node rejected the takeover");
}

console.log(
  "=== A. the survey's sequence, then what does and does not reset it ===",
);
{
  const s = await scene();
  await surveySequence(s, console.log);
  const { h, id, daemon } = s;
  console.log(
    `    node-side page is at ${s.page.url} "${s.page.title}"; daemon tabs ${JSON.stringify([...daemon.daemonTabs.keys()])}`,
  );
  // (5) time passes and a read-only agent command runs: not a drive, so nothing resets it
  console.log(
    `(5) agent snapshot: ${(await outcome(h.browsers.executeCommand(OWNER, undefined, id, { kind: "snapshot" }, { actor: "agent" }))).slice(0, 60)}`,
  );
  await show(s, "(5) after a read-only agent command");
  // (6) an agent is still allowed to drive it (control "agent" blocks nobody)
  const second = h.browsers.executeCommand(
    OWNER,
    undefined,
    id,
    { kind: "click", x: 11, y: 11 },
    { actor: "agent", agentLabel: "Other" },
  );
  await show(s, "(6a) another agent's click in flight");
  s.clickGates[1]!.resolve(actionResult(makeState(id, s.page)));
  console.log(`(6b) it settles: ${await outcome(second)}`);
  s.h.clock.set(1_700_000_000_003);
  await show(s, "(6b) after that click completed");
  await h.browsers.dispose();
  h.wire.dispose();
}

console.log("\n=== B. same stuck state; the node pushes a state event ===");
{
  const s = await scene();
  await surveySequence(s, () => undefined);
  s.daemon.notify("browser.state", {
    state: makeState(s.id, { ...s.page, title: "After click (changed)" }),
  });
  await show(s, "(7) after a node state event (title change)");
  await s.h.browsers.dispose();
  s.h.wire.dispose();
}

console.log(
  "\n=== C. same stuck state, cap = 1 tab per scope; the user opens a second tab ===",
);
{
  const s = await scene({ maxTabsPerScope: 1 });
  await surveySequence(s, () => undefined);
  s.daemon.requests.length = 0;
  const second = await s.h.browsers
    .open(OWNER, undefined, { url: "https://example.org" })
    .then(
      (r) => `resolved ${r.browser.browserId}`,
      (e: AnyRecord) =>
        `rejected ${String(e?.problem?.code)}: ${e instanceof Error ? e.message : String(e)}`,
    );
  console.log(`(8) open a second tab in the same scope: ${second}`);
  console.log(`    daemon was asked: ${JSON.stringify(s.daemon.requests)}`);
  await s.h.browsers.dispose();
  s.h.wire.dispose();
}

console.log(
  "\n=== D. control: a healthy idle tab in the same cap-1 scope is evicted for the next open ===",
);
{
  const h = makeHarness({ limits: { maxTabsPerScope: 1 } });
  const daemon = makeFakeDaemon({ machineId: "mach-a" });
  h.browsers.registerSshNode(daemon.rpc);
  await h.browsers.open(OWNER, undefined, { url: "https://example.com" });
  daemon.requests.length = 0;
  const second = await h.browsers
    .open(OWNER, undefined, { url: "https://example.org" })
    .then(
      (r) => `resolved ${r.browser.browserId}`,
      (e: AnyRecord) =>
        `rejected ${String(e?.problem?.code)}: ${e instanceof Error ? e.message : String(e)}`,
    );
  console.log(`open a second tab in the same scope: ${second}`);
  console.log(`daemon was asked: ${JSON.stringify(daemon.requests)}`);
  const { browsers } = await h.browsers.list(OWNER, undefined);
  console.log(
    `list() -> [${browsers.map((b) => `${b.browserId}: control=${b.control}`).join(", ")}]`,
  );
  await h.browsers.dispose();
  h.wire.dispose();
}
