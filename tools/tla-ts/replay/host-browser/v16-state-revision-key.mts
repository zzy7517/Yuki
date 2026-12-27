// Replays V16 (state revision key omits fields) of docs/tla-ts-findings.md.
// Lead 4 (survey L2j): the wire revision key of a tab's state section is
// `${updatedAt}:${url}:${control}:${viewerCount}` (browser.ts:1349). Two state emissions in one
// clock tick that differ only in title / loading / consoleErrorCount send no state frame, so a
// subscriber's held section stays at the first one. REAL: TaskBrowsers, createSshBrowserNode,
// createWire (clock and timers injected), stateDiff. FAKE: the daemon's notifications, socket 1.
import { browserEventTarget } from "../../../../packages/client-contracts/src/index.ts";
import {
  flush,
  makeFakeDaemon,
  makeHarness,
  makeState,
  type AnyRecord,
} from "./_fakes.mts";

const OWNER = "task-a";
const T0 = 1_700_000_000_000;
const T1 = T0 + 1;
const T2 = T0 + 2;

const h = makeHarness();
const daemon = makeFakeDaemon({
  machineId: "mach-a",
  handlers: {
    "browser.open": (params, n) => {
      const browserId = `tab-${String(n)}`;
      return {
        browserId,
        mode: "managed",
        profile: { kind: "named", name: "default" },
        startedAt: T0,
        state: makeState(browserId, { url: params.url, updatedAt: T0 }),
      };
    },
  },
});
h.browsers.registerSshNode(daemon.rpc);
const { browser } = await h.browsers.open(OWNER, undefined, {
  url: "https://example.com",
});
const id = browser.browserId as string;
const target = browserEventTarget(id);

// What socket 1 holds, the way a client's wire store holds it: a snapshot replaces, a patch
// merges. And what it was told by "state" events, the way the client's controller holds it
// (center-browser-tab.tsx:445-451: applyState(event.data.state)).
const held: {
  sections: Record<string, AnyRecord>;
  revisions: Record<string, string>;
} = { sections: {}, revisions: {} };
const live = { state: undefined as AnyRecord | undefined };
const log: string[] = [];
h.wire.attachSink((addressed) => {
  if (addressed.socketId !== 1) {
    return;
  }
  const frame = addressed.frame as AnyRecord;
  if (frame.type === "state" && frame.snapshot !== undefined) {
    held.sections = frame.snapshot.sections;
    held.revisions = frame.snapshot.revisions;
    log.push(`snapshot (sections ${Object.keys(held.sections).join(",")})`);
  } else if (frame.type === "state" && frame.patch !== undefined) {
    Object.assign(held.sections, frame.patch.sections);
    held.revisions = frame.patch.revisions;
    log.push(`patch (sections ${Object.keys(frame.patch.sections).join(",")})`);
  } else if (frame.type === "event" && frame.name === "state") {
    live.state = frame.data.state;
    log.push(
      `event "state" title=${live.state.title} loading=${live.state.loading} consoleErrorCount=${live.state.consoleErrorCount}`,
    );
  } else if (frame.type === "event") {
    log.push(`event "${String(frame.name)}"`);
  }
});

h.wire.subscribe(1, target);

const section = (): string =>
  `section.title=${String(held.sections.state?.title)} loading=${String(held.sections.state?.loading)} consoleErrorCount=${String(held.sections.state?.consoleErrorCount)} updatedAt=${String(held.sections.state?.updatedAt)} [revision ${String(held.revisions.state)}]`;
const liveText = (): string =>
  live.state === undefined
    ? "none"
    : `live.title=${String(live.state.title)} loading=${String(live.state.loading)} consoleErrorCount=${String(live.state.consoleErrorCount)} updatedAt=${String(live.state.updatedAt)}`;
// The client's choice between the two (center-browser-tab.tsx:176-181): the section when it is
// at least as new as the live state, else the live state.
const clientShows = (): string => {
  const sec = held.sections.state;
  if (
    sec !== undefined &&
    (live.state === undefined || sec.updatedAt >= live.state.updatedAt)
  ) {
    return `section -> title=${String(sec.title)} loading=${String(sec.loading)}`;
  }
  return live.state === undefined
    ? "initial"
    : `live -> title=${String(live.state.title)} loading=${String(live.state.loading)}`;
};

const step = async (
  label: string,
  tick: number,
  push: { title: string; loading?: boolean; consoleErrorCount?: number },
): Promise<void> => {
  log.length = 0;
  h.clock.set(tick);
  daemon.notify("browser.state", {
    state: makeState(id, {
      url: "https://example.com",
      title: push.title,
      loading: push.loading,
      consoleErrorCount: push.consoleErrorCount,
    }),
  });
  await flush();
  console.log(label);
  console.log(`   wire -> socket 1: ${JSON.stringify(log)}`);
  console.log(`   socket 1 holds:   ${section()}`);
  console.log(
    `   host list():      title=${String((await h.browsers.list(OWNER, undefined)).browsers[0]?.title)}`,
  );
  console.log(
    `   wire.snapshot():  title=${String((h.wire.snapshot(target)?.sections.state as AnyRecord | undefined)?.title)}   <- what r3:839 reads`,
  );
  console.log(`   client rule:      ${clientShows()}   (live: ${liveText()})`);
};

console.log(`subscribed socket 1 to ${target}`);
console.log(`   wire -> socket 1: ${JSON.stringify(log.splice(0))}`);
console.log(`   socket 1 holds:   ${section()}`);

await step('(1) tick T1: title -> "Title 1"', T1, { title: "Title 1" });
await step('(2) tick T1 again (same millisecond): title -> "Title 2"', T1, {
  title: "Title 2",
});
await step("(3) tick T1 again: loading -> true", T1, {
  title: "Title 2",
  loading: true,
});
await step("(4) tick T2 (next millisecond): consoleErrorCount -> 3", T2, {
  title: "Title 2",
  loading: true,
  consoleErrorCount: 3,
});
await step('(5) tick T2 again: title -> "Title 5"', T2, {
  title: "Title 5",
  loading: true,
  consoleErrorCount: 3,
});

console.log("\n(6) a client that connects NOW gets a fresh snapshot:");
let toSocket2: AnyRecord | undefined;
h.wire.attachSink((addressed) => {
  if (addressed.socketId === 2 && toSocket2 === undefined) {
    toSocket2 = addressed.frame as AnyRecord;
  }
});
h.wire.subscribe(2, target);
console.log(
  `   wire -> socket 2: ${toSocket2?.type} title=${String((toSocket2?.snapshot?.sections as AnyRecord | undefined)?.state?.title)}`,
);

await h.browsers.dispose();
h.wire.dispose();
