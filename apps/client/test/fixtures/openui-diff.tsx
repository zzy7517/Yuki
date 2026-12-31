import { mount } from "nsh";
import { InlineDiffBlock } from "../../src/plugins/generative-ui/diff-view";

mount(() => (
  <InlineDiffBlock
    file="example.ts"
    plus={2}
    minus={2}
    hunks={[
      {
        oldStart: 10,
        oldLines: 1,
        newStart: 10,
        newLines: 1,
        heading: "first",
        lines: [
          { kind: "del", text: "oldFirst" },
          { kind: "add", text: "newFirst" },
        ],
      },
      {
        oldStart: 57,
        oldLines: 2,
        newStart: 56,
        newLines: 2,
        heading: "second",
        lines: [
          { kind: "context", text: "shared" },
          { kind: "del", text: "removed" },
          { kind: "add", text: "inserted" },
        ],
      },
    ]}
    annotations={[
      { line: 0, label: "Summary", tone: "neutral", body: "" },
      { line: 10, label: "Replacement", tone: "info", body: "" },
      { line: 57, label: "Addition", tone: "success", body: "" },
      { line: 58, label: "Deletion", tone: "danger", body: "" },
      { line: 99, label: "Outside", tone: "warning", body: "" },
    ]}
  />
));
