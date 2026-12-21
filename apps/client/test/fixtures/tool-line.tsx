import type { RunBlock } from "@yuki/client-contracts";
import { mount, Text, View } from "nsh";
import { callsLine } from "../../src/pages/chat/run/tool-line";

// The gray line a reply's calls fold under, as the reader's language says it.
const blocks: RunBlock[] = [
  { type: "thinking", id: "t", text: "hmm" },
  {
    type: "tool",
    id: "a",
    name: "read",
    input: { path: "src/auth/config.ts" },
    status: "completed",
  },
  {
    type: "tool",
    id: "b",
    name: "grep",
    input: { pattern: "sameSite" },
    status: "completed",
  },
  {
    type: "tool",
    id: "c",
    name: "edit",
    input: {
      file_path: "src/auth/config.ts",
      old_string: "a",
      new_string: "b",
    },
    status: "completed",
  },
  {
    type: "tool",
    id: "d",
    name: "bash",
    input: { command: "pnpm test" },
    status: "completed",
  },
  {
    type: "tool",
    id: "e",
    name: "write",
    input: { file_path: "docs/auth.md", content: "x" },
    status: "completed",
  },
];

function Fixture() {
  return (
    <View>
      <Text testID="line">{callsLine(blocks)}</Text>
      <Text testID="one">{callsLine(blocks.slice(0, 2))}</Text>
    </View>
  );
}
mount(Fixture);
