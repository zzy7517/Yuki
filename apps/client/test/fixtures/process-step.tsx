import { Palette } from "../../src/ui";
import type { RunBlock } from "@yuki/client-contracts";
import { mount, View } from "nsh";
import { palette } from "../../src/components";
import { ProcessStep } from "../../src/pages/chat/process-step";

const steps: RunBlock[] = [
  {
    type: "tool",
    id: "s1",
    name: "esmrun",
    input: { script: "const files = await eta.fs.list('src');" },
    status: "completed",
  },
  {
    type: "tool",
    id: "s2",
    output: "Rendered result",
    name: "esmrun",
    input: { script: "return await eta.fs.read('src/foo.ts');" },
    details: { effects: [{ name: "view", detail: "src/foo.ts" }] },
    status: "completed",
  },
  {
    type: "tool",
    id: "s3",
    name: "Bash",
    input: { command: "ls -la" },
    status: "completed",
  },
  {
    type: "tool",
    id: "s4",
    name: "web_search",
    input: { query: "docs" },
    output: JSON.stringify({
      searchResults: [
        { title: "Documentation", url: "https://example.org/docs" },
        { title: "Unsafe URL", url: "javascript:alert(0)" },
      ],
    }),
    status: "completed",
  },
  {
    type: "tool",
    id: "s5",
    name: "sql",
    input: { query: "select name from users" },
    details: { sqlResult: { columns: ["name"], rows: [["Ada"], [null]] } },
    status: "completed",
  },
  {
    type: "tool",
    id: "s6",
    name: "sql",
    input: { query: "select a.id, b.id" },
    details: { sqlResult: { columns: ["id", "id"], rows: [[7, 42]] } },
    status: "completed",
  },
  {
    type: "tool",
    id: "s7",
    name: "sql",
    input: { query: "select body" },
    details: { sqlResult: { columns: ["body"], rows: [["one\ntwo"]] } },
    status: "completed",
  },
];

function Fixture() {
  const c = () => palette("light");
  return (
    <Palette.Provider value={c}>
      <View style={{ flex: 1, backgroundColor: c().canvas }}>
        {steps.map((step) => (
          <ProcessStep value={step} />
        ))}
      </View>
    </Palette.Provider>
  );
}
mount(Fixture);
