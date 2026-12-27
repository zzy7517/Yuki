import { Button, Palette } from "../../src/ui";
import type {
  AgentMessage,
  MessageView,
  ViewMessageRow,
} from "@yuki/client-contracts";
import { palette } from "../../src/components";
import { MemberRun } from "../../src/pages/chat/run/member-run";
import { createHost, Host } from "../../src/services/host";
import { colorScheme, mount, signal, View, windowSize } from "nsh";

const at = Date.UTC(2026, 10, 21, 9, 30);
/** What the turn before the reply's said; what each run streams while it writes. */
const earlier = "Here is what I found: baseUrl lacks /v1.";
const lastStream = "Still checking the key.";
const ownStream = "The key is in the environment.";

function row(seq: number, message: Record<string, unknown>): ViewMessageRow {
  return {
    entryId: `e${seq}`,
    seq,
    at: at + seq,
    message: { timestamp: at + seq, ...message } as unknown as AgentMessage,
  };
}

/** A message the view's stream holds. */
const streamOf = (text: string, stamp: number): AgentMessage =>
  ({
    role: "assistant",
    content: [{ type: "text", text }],
    timestamp: stamp,
  }) as AgentMessage;

/** The member's session: the turn before the reply's, whole. */
const before = [
  row(1, { role: "user", content: "Why does the model return 401?" }),
  row(2, { role: "assistant", content: [{ type: "text", text: earlier }] }),
];
/** The session once the reply's run has begun: its briefing follows the turn before. */
const begun = [...before, row(3, { role: "user", content: "And the key?" })];

function reply(
  id: string,
  status: MessageView["status"],
  data: Record<string, unknown>,
): MessageView {
  return {
    id,
    conversationId: "group",
    seq: 2,
    kind: "message",
    author: "agent",
    agentId: "ada",
    text: "",
    thinking: "",
    status,
    revision: 1,
    mentions: [],
    rootMessageId: null,
    replyToId: null,
    data,
    createdAt: at,
    updatedAt: at,
  };
}

function Fixture() {
  const host = createHost();
  host.address.set({ origin: "http://example.invalid" });
  host.call = async <T,>() => undefined as T;
  /** The reply the panel reads: the one at work, then the one queued behind it. */
  const shown = signal<MessageView>(reply("ada-1", "working", { runFrom: 0 }));
  const session = (messages: ViewMessageRow[], streaming: AgentMessage) => ({
    version: 1,
    revisions: {},
    sections: {
      transcript: { messages },
      // The turn before's last words are still streaming: the view is from before the next run.
      core: { session: "s-ada", running: true, streaming },
    },
  });
  const push = (messages: ViewMessageRow[], streaming: AgentMessage) => {
    host.state.update((state) => ({
      ...state,
      targets: {
        ...state.targets,
        "sessions.s-ada": session(messages, streaming),
      },
    }));
  };
  host.state.update((state) => ({
    ...state,
    status: "open",
    targets: {
      agents: {
        version: 1,
        revisions: {},
        sections: { list: [{ id: "ada", name: "Ada" }] },
      },
      "sessions.s-ada": session(before, streamOf(lastStream, at + 3)),
    },
  }));
  return (
    <Palette.Provider value={() => palette(colorScheme())}>
      <Host.Provider value={host}>
        <View style={{ flex: 1 }}>
          <MemberRun
            session="s-ada"
            agentId="ada"
            phone={windowSize().width < 600}
            reply={shown()}
            onClose={() => {}}
          />
          <Button
            label="Queue behind"
            onPress={() => {
              shown.set(reply("ada-2", "queued", {}));
            }}
          />
          <Button
            label="Run begins"
            // The row says where the run starts; the view is still the turn before's.
            onPress={() => {
              shown.set(reply("ada-2", "working", { runFrom: 2 }));
            }}
          />
          <Button
            label="View catches up"
            // The view is from after the run began: its briefing is in, its stream is its own.
            onPress={() => {
              push(begun, streamOf(ownStream, at + 5));
            }}
          />
        </View>
      </Host.Provider>
    </Palette.Provider>
  );
}
mount(Fixture);
