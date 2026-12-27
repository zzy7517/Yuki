import { Button } from "../../src/ui";
import { PROTOCOL_VERSION } from "@yuki/client-wire-proto";
import type { WireSocketEvents } from "@yuki/client-transport";
import { mount, signal, Text, View } from "nsh";

import {
  createHost,
  followSession,
  Host,
  useHost,
} from "../../src/services/host";

function SessionWatcher(props: { sessionId: () => string | undefined }) {
  const host = useHost();
  followSession(props.sessionId);
  const used = () =>
    host.section<{ used: number }>(
      `sessions.${props.sessionId() ?? ""}`,
      "context",
    )?.used ?? -1;
  const missing = () =>
    Boolean(host.state().missing[`sessions.${props.sessionId() ?? ""}`]);
  return (
    <View>
      <Text>{`used:${used()}`}</Text>
      <Text>{`missing:${missing()}`}</Text>
    </View>
  );
}

function Fixture() {
  const sockets: WireSocketEvents[] = [];
  const frames = signal<string[]>([]);
  const activeSession = signal<string | undefined>("sess-1");
  let serverGeneration = 1;
  let failFirstVisit = true;
  const openedOnServer = new Set<string>();

  const host = createHost({
    openSocket: (address, events) => {
      sockets.push(events);
      const gen = serverGeneration;
      frames.update((all) => [...all, `open:${address.origin}:g${gen}`]);
      return {
        close: () => {},
        send: (raw) => {
          const parsed = JSON.parse(raw) as {
            op: string;
            target?: string;
            action?: string;
            requestId?: string;
            args?: { session?: string };
          };
          if (parsed.op === "call") {
            const sess = parsed.args?.session ?? "";
            frames.update((all) => [
              ...all,
              `call:g${gen}:${parsed.target}.${parsed.action}:${sess}`,
            ]);
            if (parsed.target === "sessions" && parsed.action === "resync") {
              if (sess === "sess-2" && failFirstVisit) {
                failFirstVisit = false;
                events.message(
                  JSON.stringify({
                    type: "reply",
                    ok: false,
                    requestId: parsed.requestId,
                    error: "try again",
                  }),
                );
                return;
              }
              openedOnServer.add(`${gen}:${sess}`);
              events.message(
                JSON.stringify({
                  type: "reply",
                  ok: true,
                  requestId: parsed.requestId,
                  result: { ok: true },
                }),
              );
            }
            return;
          }
          if (
            parsed.op === "subscribe" &&
            parsed.target !== undefined &&
            parsed.target !== ""
          ) {
            frames.update((all) => [...all, `sub:g${gen}:${parsed.target}`]);
            const sess = parsed.target.replace(/^sessions\./u, "");
            if (openedOnServer.has(`${gen}:${sess}`)) {
              events.message(
                JSON.stringify({
                  type: "state",
                  target: parsed.target,
                  version: gen,
                  snapshot: {
                    sections: { context: { used: gen * 1000 } },
                    revisions: { context: `rev-${gen}` },
                  },
                }),
              );
            } else {
              events.message(
                JSON.stringify({
                  type: "event",
                  target: parsed.target,
                  name: "target:missing",
                }),
              );
            }
          }
        },
      };
    },
  });

  const greet = (tasksTitle = "Original title") => {
    const current = sockets.at(-1);
    if (!current) {
      return;
    }
    eventsOpenAndGreet(current, tasksTitle);
  };

  function eventsOpenAndGreet(events: WireSocketEvents, tasksTitle: string) {
    events.open();
    events.message(
      JSON.stringify({
        type: "hello",
        protocolVersion: PROTOCOL_VERSION,
        ops: [
          { name: "sessions.resync", target: "sessions", action: "resync" },
        ],
        mounted: [],
        state: {
          tasks: {
            sections: {
              list: [{ id: "task-1", title: tasksTitle, status: "todo" }],
            },
            revisions: { list: `r-${serverGeneration}` },
          },
        },
      }),
    );
  }

  host.start({ origin: "http://host-a.invalid" });

  const taskTitle = () =>
    host.list<{ id: string; title: string }>("tasks")[0]?.title ?? "none";

  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1, gap: 8, padding: 16 }}>
        <Button
          label="Greet"
          onPress={() => {
            greet();
          }}
        />
        <Button
          label="Drop and restart server"
          onPress={() => {
            serverGeneration += 1;
            sockets.at(-1)?.close();
          }}
        />
        <Button
          label="New wire reconnect"
          onPress={() => {
            serverGeneration += 1;
            host.start(
              { origin: "http://host-a.invalid" },
              { keepWorkspace: true },
            );
            greet();
          }}
        />
        <Button
          label="Optimistic then switch host"
          onPress={() => {
            void host.optimistic(
              "task-1",
              { title: "Stale optimistic title" },
              async () => undefined,
            );
            serverGeneration += 1;
            host.start({ origin: "http://host-b.invalid" });
            greet("Host B fresh title");
          }}
        />
        <Button
          label="Switch session"
          onPress={() => {
            activeSession.update((id) =>
              id === "sess-1" ? "sess-2" : "sess-1",
            );
          }}
        />
        <SessionWatcher sessionId={activeSession} />
        <SessionWatcher sessionId={activeSession} />
        <Text>{`task:${taskTitle()}`}</Text>
        <Text>{frames().join(" | ")}</Text>
      </View>
    </Host.Provider>
  );
}

mount(Fixture);
