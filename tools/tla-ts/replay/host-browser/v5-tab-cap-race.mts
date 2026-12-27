// Replays V5 (concurrent opens bypass the tab cap) of docs/tla-ts-findings.md.
// Lead 2 (survey L2a): two concurrent open() calls for one scope both pass the host-side cap
// check and both register. Real code: TaskBrowsers.open / #enforceTabLimits / #registerTab and the
// real createSshBrowserNode adapter. Fake: the daemon holds each browser.open reply (a real open is
// an RPC round trip, or a Chromium launch) until the script releases it.
import {
  flush,
  makeFakeDaemon,
  makeHarness,
  makeState,
  outcome,
  type AnyRecord,
} from "./_fakes.mts";

const OWNER = "task-a";
const CAP = { maxTabsPerScope: 1 };

type Held = {
  n: number;
  params: AnyRecord;
  gate: ReturnType<typeof Promise.withResolvers<AnyRecord>>;
};

function scene(): {
  h: ReturnType<typeof makeHarness>;
  daemon: ReturnType<typeof makeFakeDaemon>;
  held: Held[];
} {
  const held: Held[] = [];
  const daemon = makeFakeDaemon({
    machineId: "mach-a",
    label: "Mac",
    handlers: {
      "browser.open": (params, n) => {
        const gate = Promise.withResolvers<AnyRecord>();
        held.push({ n, params, gate });
        return gate.promise;
      },
    },
  });
  const h = makeHarness({ limits: CAP });
  h.browsers.registerSshNode(daemon.rpc);
  return { h, daemon, held };
}

function release(item: Held, daemon: ReturnType<typeof makeFakeDaemon>): void {
  const browserId = `tab-${String(item.n)}`;
  daemon.daemonTabs.set(browserId, { openedByRequest: item.n, closed: false });
  item.gate.resolve({
    browserId,
    mode: "managed",
    profile: { kind: "named", name: "default" },
    startedAt: 100 + item.n,
    state: makeState(browserId, { url: item.params.url }),
  });
}

async function table(
  h: ReturnType<typeof makeHarness>,
  step: string,
): Promise<void> {
  await flush();
  const { browsers } = await h.browsers.list(OWNER, undefined);
  console.log(
    `${step.padEnd(52)} list() -> ${browsers.length} tab(s): [${browsers.map((b) => `${b.browserId}(${b.url})`).join(", ")}]  (host cap per scope = ${String(CAP.maxTabsPerScope)})`,
  );
}

console.log(
  "=== A. two open() calls started back to back, neither awaited ===",
);
{
  const { h, daemon, held } = scene();
  const first = h.browsers.open(OWNER, undefined, { url: "https://a.test" });
  const second = h.browsers.open(OWNER, undefined, { url: "https://b.test" });
  // The second request may be refused before the daemon sees it.
  const secondResult = outcome(second);
  await table(h, "(1) both in flight");
  console.log(
    `${"   daemon was asked:".padEnd(52)} ${JSON.stringify(daemon.requests)}`,
  );
  release(held[0]!, daemon);
  if (held[1]) {
    release(held[1], daemon);
  }
  console.log(
    `(2) first open settles:  ${await outcome(first.then((r) => ({ browserId: r.browser.browserId })))}`,
  );
  console.log(`(3) second open settles: ${await secondResult}`);
  await table(h, "(3) after both settled");
  const since3 = daemon.requests.length;
  // "evicts at most one victim per call": the next sequential open evicts one and adds one.
  const third = h.browsers.open(OWNER, undefined, { url: "https://c.test" });
  await flush();
  const next = held.at(-1);
  if (!next) {
    throw new Error("missing open");
  }
  release(next, daemon);
  console.log(
    `(4) a later sequential open: ${await outcome(third.then((r) => ({ browserId: r.browser.browserId })))}`,
  );
  console.log(
    `${"   daemon was asked since (3):".padEnd(52)} ${JSON.stringify(daemon.requests.slice(since3))}`,
  );
  await table(h, "(4) after one more sequential open");
  await h.browsers.dispose();
  h.wire.dispose();
}

console.log(
  "\n=== B. control: the same two opens, each awaited before the next starts ===",
);
{
  const { h, daemon, held } = scene();
  const first = h.browsers.open(OWNER, undefined, { url: "https://a.test" });
  await flush();
  release(held[0]!, daemon);
  console.log(
    `(1) first open settles:  ${await outcome(first.then((r) => ({ browserId: r.browser.browserId })))}`,
  );
  await table(h, "(1) after the first");
  daemon.requests.length = 0;
  const second = h.browsers.open(OWNER, undefined, { url: "https://b.test" });
  await flush();
  release(held[1]!, daemon);
  console.log(
    `(2) second open settles: ${await outcome(second.then((r) => ({ browserId: r.browser.browserId })))}`,
  );
  console.log(
    `${"   daemon was asked:".padEnd(52)} ${JSON.stringify(daemon.requests)}`,
  );
  await table(h, "(2) after the second");
  await h.browsers.dispose();
  h.wire.dispose();
}
