import { mount, signal, Text, View } from "nsh";
import { createHost, Host } from "../../src/services/host";
import { ChildSessions } from "../../src/pages/chat/children";
import { NativeActions } from "../../src/pages/chat/native-actions";

function Fixture() {
  const host = createHost();
  host.state.update((state) => ({
    ...state,
    status: "open",
    targets: {
      "sessions.first": {
        version: 1,
        revisions: {},
        sections: {
          liveFacts: { goals: false },
          subagents: [],
          nativeChildren: [
            {
              id: "x",
              name: "Review",
              model: "mini",
              status: "completed",
              background: true,
              output: "Native reply",
            },
          ],
        },
      },
      agents: {
        version: 1,
        revisions: {},
        sections: { list: [{ id: "ada", runtime: "claude" }] },
      },
    },
    ops: [
      "sessions.subagent",
      "sessions.nativeActions",
      "sessions.exportVoyage",
      "sessions.fork",
      "sessions.sideQuestion",
      "sessions.structuredOutput",
    ],
  }));
  const calls = signal<string[]>([]);
  host.call = async <T,>(target: string, action: string, input?: unknown) => {
    const args = input as {
      session: string;
      question?: string;
      name?: string;
      prompt?: string;
      schema?: string;
    };
    calls.update((list) => [
      ...list,
      target + "." + action + " " + args.session,
    ]);
    if (action === "subagent") {
      const request = input as { action: string; text: string };
      if (request.action === "spawn")
        host.state.update((s) => ({
          ...s,
          targets: {
            ...s.targets,
            "sessions.first": {
              version: 2,
              revisions: {},
              sections: {
                liveFacts: { goals: false },
                subagents: [
                  {
                    id: "child",
                    task: request.text,
                    state: "idle",
                    runtime: "claude",
                    report: {
                      text: "Test result",
                      turn: 1,
                      outcome: "completed",
                      shared: false,
                    },
                  },
                ],
              },
            },
          },
        }));
      return { id: "child" } as T;
    }
    if (
      action === "exportVoyage" &&
      (input as { confirmed: boolean }).confirmed
    )
      return { path: "/host/session.jsonl", count: 3 } as T;
    if (action === "nativeActions")
      return { fork: true, sideQuestion: true, structuredOutput: true } as T;
    if (action === "fork")
      return { conversationId: "copy", name: args.name } as T;
    if (action === "sideQuestion")
      return { answer: "Aside " + args.question } as T;
    if (action === "structuredOutput")
      return {
        json: JSON.stringify({
          [JSON.parse(args.schema!).required[0]]: args.prompt,
        }),
      } as T;
    throw new Error("Unexpected action");
  };
  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1 }}>
        <ChildSessions session="first" agentId="ada" />
        <NativeActions session="first" title="Plan" busy={false} />
        <Text>{calls().join("\n")}</Text>
      </View>
    </Host.Provider>
  );
}
mount(Fixture);
