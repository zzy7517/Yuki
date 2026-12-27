import type { InteractionView } from "@yuki/client-contracts";
import { WireError } from "@yuki/client-contracts/wire";
import { mount, signal, Text, View } from "nsh";
import { Screen, sizes } from "../../src/components";
import { NotificationHost } from "../../src/components/notifications";
import { Question } from "../../src/pages/chat/approvals";
import { createHost, Host } from "../../src/services/host";

/*
 * One approval to operate an app, on its card, on a host that refuses an allow for the code
 * (`proof_wrong`), as it does when the code the card shows is no longer the one it holds. What
 * the host was sent is repeated on screen; the refusal is said where every refusal is.
 */

const start = Date.now() - 60_000;

const question: InteractionView = {
  id: "q-cu",
  sessionId: "s-ada",
  questionId: "c-cu",
  agentId: "Ada",
  conversationId: "group",
  replyId: null,
  computerUse: {
    appName: "Notes",
    bundleId: "com.apple.Notes",
    signer: "Software Signing",
    tool: "computer_click",
    proofCode: "4821",
  },
  prompt:
    'Allow the agent to operate "Notes" (com.apple.Notes) with computer_click?',
  context: "Signed by Software Signing.",
  options: ["allow_once", "allow_always", "refuse"],
  multi: false,
  status: "pending",
  answer: null,
  revision: 1,
  createdAt: start,
  updatedAt: start,
};

function Fixture() {
  const host = createHost();
  const asked = signal<InteractionView[]>([question]);
  const sent = signal("Nothing sent");
  host.state.update((prev) => ({
    ...prev,
    status: "open",
    ops: ["inbox.answer"],
    targets: {
      ...prev.targets,
      agents: {
        version: 1,
        revisions: {},
        sections: { list: [{ id: "Ada", name: "Ada" }] },
      },
      inbox: {
        version: 1,
        revisions: {},
        sections: { list: asked(), items: [], reviews: [] },
      },
    },
  }));
  host.address.set({ origin: "http://example.invalid" });
  Object.assign(host, {
    call: async (target: string, op: string, input?: unknown) => {
      if (target === "inbox" && op === "answer") {
        sent.set(JSON.stringify(input));
        // The code on this card is not the one the host holds for the request.
        throw new WireError(
          "server",
          "That is not the code on this request. Read it again and retry.",
          { code: "proof_wrong" },
        );
      }
      return undefined;
    },
  });

  return (
    <Host.Provider value={host}>
      <Screen.Provider value={(): "desktop" => "desktop"}>
        <View style={{ flex: 1 }}>
          <Text>{sent()}</Text>
          <View style={{ width: sizes.panel, alignSelf: "flex-end" }}>
            <Question item={question} keys />
          </View>
        </View>
        <NotificationHost />
      </Screen.Provider>
    </Host.Provider>
  );
}

mount(Fixture);
