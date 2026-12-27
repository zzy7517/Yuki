// Replays V6 (duplicate tab id leaves the node's tab open) of docs/tla-ts-findings.md.
// Lead 3 (survey L2b): a node that answers an open() with a browserId the host already tracks.
// The host refuses the duplicate, but after node.open() already succeeded, and never asks the node
// to close what it just opened. Real code: TaskBrowsers.open / #registerTab and the real
// createSshBrowserNode adapter. Fake: a daemon whose ids collide (the "buggy or hostile node" the
// comment at browser.ts:1307 names), which keeps a list of the tabs it really has open.
import {
  flush,
  makeFakeDaemon,
  makeHarness,
  makeState,
  outcome,
  type AnyRecord,
} from "./_fakes.mts";

const OWNER = "task-a";
type Gate = ReturnType<typeof Promise.withResolvers<AnyRecord>>;

interface Scene {
  h: ReturnType<typeof makeHarness>;
  daemon: ReturnType<typeof makeFakeDaemon>;
  /** What the daemon really has open: one entry per successful browser.open. */
  realTabs: { id: string; url: string; closed: boolean }[];
  /** When set, the next browser.open is held until the gate is released. */
  held: Gate | undefined;
  /** Takes the node out of the host registry (what a disconnect does). */
  unregister: () => void;
}

function scene(idFor: (n: number) => string): Scene {
  const realTabs: Scene["realTabs"] = [];
  let held: Gate | undefined;
  const daemon = makeFakeDaemon({
    machineId: "mach-a",
    label: "Mac",
    handlers: {
      "browser.open": (params, n) => {
        const browserId = idFor(n);
        const reply = {
          browserId,
          mode: "managed",
          profile: { kind: "named", name: "default" },
          startedAt: 100 + n,
          state: makeState(browserId, { url: params.url }),
        };
        const opened = (): AnyRecord => {
          realTabs.push({
            id: browserId,
            url: String(params.url),
            closed: false,
          });
          return reply;
        };
        if (held === undefined) {
          return opened();
        }
        const gate = held;
        held = undefined;
        return gate.promise.then(opened);
      },
      "browser.close": (params) => {
        const target = realTabs
          .filter((t) => t.id === params.browserId && !t.closed)
          .at(-1);
        if (target !== undefined) {
          target.closed = true;
        }
        return { closed: target !== undefined };
      },
    },
  });
  const h = makeHarness();
  const unregister = h.browsers.registerSshNode(daemon.rpc);
  return {
    h,
    daemon,
    realTabs,
    get held() {
      return held;
    },
    set held(v) {
      held = v;
    },
    unregister,
  };
}

async function report(s: Scene, step: string): Promise<void> {
  await flush();
  const { browsers } = await s.h.browsers.list(OWNER, undefined);
  console.log(
    `${step.padEnd(42)} host table: [${browsers.map((b) => `${b.browserId}(${b.url})`).join(", ")}]`,
  );
  console.log(
    `${"   daemon really has open:".padEnd(42)} ${JSON.stringify(s.realTabs.filter((t) => !t.closed).map((t) => `${t.id}(${t.url})`))}`,
  );
}

console.log(
  "=== A. the daemon answers the second open with an id the host already tracks ===",
);
{
  const s = scene((n) => (n === 2 ? "tab-1" : `tab-${String(n)}`));
  console.log(
    `(1) first open:  ${await outcome(s.h.browsers.open(OWNER, undefined, { url: "https://a.test" }).then((r) => ({ browserId: r.browser.browserId })))}`,
  );
  await report(s, "(1) after the first open");
  s.daemon.requests.length = 0;
  console.log(
    `(2) second open: ${await outcome(s.h.browsers.open(OWNER, undefined, { url: "https://b.test" }).then((r) => ({ browserId: r.browser.browserId })))}`,
  );
  await report(s, "(2) after the second open was refused");
  console.log(
    `${"   daemon was asked since (1):".padEnd(42)} ${JSON.stringify(s.daemon.requests)}`,
  );
  await s.h.browsers.dispose();
  s.h.wire.dispose();
}

console.log(
  "\n=== B. contrast: the other post-open guard (browser.ts:514-528) does ask the node to close ===",
);
{
  const s = scene((n) => `tab-${String(n)}`);
  const gate = Promise.withResolvers<AnyRecord>();
  s.held = gate;
  const opening = s.h.browsers.open(OWNER, undefined, {
    url: "https://a.test",
  });
  await flush();
  s.daemon.requests.length = 0;
  // The node this open is waiting on is taken out of the registry while its reply is in flight.
  s.unregister();
  gate.resolve(undefined);
  console.log(
    `open: ${await outcome(opening.then((r) => ({ browserId: r.browser.browserId })))}`,
  );
  await report(s, "after the node went away mid-open");
  console.log(
    `${"   daemon was asked:".padEnd(42)} ${JSON.stringify(s.daemon.requests)}`,
  );
  await s.h.browsers.dispose();
  s.h.wire.dispose();
}
