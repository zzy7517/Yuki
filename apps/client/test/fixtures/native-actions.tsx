import { mount, signal, Text, View } from "nsh";
import { createHost, Host } from "../../src/services/host";
import { NativeActions } from "../../src/pages/chat/native-actions";

function Fixture() {
  const host = createHost();
  host.state.update((state) => ({
    ...state,
    status: "open",
    ops: [
      "sessions.nativeActions",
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
        <NativeActions session="first" title="Plan" busy={false} />
        <Text>{calls().join("\n")}</Text>
      </View>
    </Host.Provider>
  );
}
mount(Fixture);
