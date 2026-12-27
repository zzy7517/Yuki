import type { RunBlock, ToolBlock } from "@yuki/client-contracts";
import { expect, test } from "nsh/test";
import {
  callsLine,
  fileName,
  processFailureCount,
  processSummary,
  toolLine,
  toolText,
} from "../src/pages/chat/run/tool-line";

// A call is said as a verb and its object, from the shape of what it was called with, whichever
// runtime named the call; a reply's calls fold under one line of these.

const call = (name: string, input: unknown, details?: unknown): ToolBlock => ({
  type: "tool",
  id: name,
  name,
  input,
  status: "completed",
  details,
});

test("a file read, however the runtime names it, is Read and the file's own name", () => {
  for (const name of ["read", "Read", "read_file", "view", "mcp__fs__read"]) {
    expect(
      toolText(toolLine(call(name, { file_path: "src/auth/config.ts" }))),
    ).toBe("Read config.ts");
  }
  expect(
    toolText(
      toolLine(call("read", { path: "/home/dev/work/web/package.json" })),
    ),
  ).toBe("Read package.json");
  // A directory path keeps the directory, a bare trailing slash is nothing.
  expect(fileName("/home/dev/work/web/")).toBe("web");
});

test("a search is Searched and what it looked for; a fetch, Fetched and its URL", () => {
  expect(
    toolText(toolLine(call("grep", { pattern: "sameSite", path: "src/auth" }))),
  ).toBe("Searched sameSite");
  expect(toolText(toolLine(call("glob", { pattern: "**/*.ts" })))).toBe(
    "Searched **/*.ts",
  );
  expect(toolText(toolLine(call("find", { path: "src" })))).toBe(
    "Searched src",
  );
  expect(
    toolText(toolLine(call("webfetch", { url: "https://example.com/a?b=1" }))),
  ).toBe("Fetched https://example.com/a?b=1");
});

test("an edit, a write and a command are said by what they did", () => {
  expect(
    toolText(
      toolLine(
        call("Edit", {
          file_path: "src/auth/config.ts",
          old_string: "a",
          new_string: "b",
        }),
      ),
    ),
  ).toBe("Edited config.ts");
  expect(
    toolText(
      toolLine(
        call("edit", { path: "a.ts" }, { patch: "--- a.ts\n+++ a.ts\n" }),
      ),
    ),
  ).toBe("Edited a.ts");
  expect(
    toolText(
      toolLine(call("write", { file_path: "docs/auth.md", content: "# Auth" })),
    ),
  ).toBe("Wrote auth.md");
  expect(toolText(toolLine(call("bash", { command: "pnpm test auth" })))).toBe(
    "Ran pnpm test auth",
  );
  // A multi-line command is one line, and a long one is cut.
  expect(
    toolText(toolLine(call("bash", { command: "echo a\necho   b" }))),
  ).toBe("Ran echo a echo b");
  expect(
    toolText(toolLine(call("bash", { command: `pnpm ${"x".repeat(80)}` }))),
  ).toMatch(/…$/u);
});

test("a plan is Planned, and a call nothing is known of keeps its own name", () => {
  expect(
    toolText(
      toolLine(
        call("TodoWrite", { todos: [{ content: "a", status: "pending" }] }),
      ),
    ),
  ).toBe("Planned");
  expect(
    toolText(
      toolLine(
        call("esmrun", { script: "const files = await eta.fs.list('src');" }),
      ),
    ),
  ).toBe("esmrun const files = await eta.fs.list('src');");
  expect(
    toolText(toolLine(call("ask_user", { question: "Lax or Strict?" }))),
  ).toBe("ask_user Lax or Strict?");
});

test("the line spells each call out once, in order, and says how many more there are past four", () => {
  const read = call("read", { path: "a.ts" });
  const other = call("read", { path: "b.ts" });
  const run = call("bash", { command: "pnpm test" });
  const thought: RunBlock = { type: "thinking", id: "t", text: "hmm" };
  const steer: RunBlock = { type: "steer", id: "s" };
  expect(callsLine([thought])).toBeUndefined();
  expect(callsLine([thought, steer])).toBeUndefined();
  expect(callsLine([thought, read, steer])).toBe("Read a.ts");
  // A call that repeats the one before it is said once.
  expect(callsLine([read, { ...read, id: "again" }, run])).toBe(
    "Read a.ts · Ran pnpm test",
  );
  expect(
    callsLine([
      read,
      other,
      run,
      read,
      { ...run, id: "r2" },
      { ...run, id: "r3" },
    ]),
  ).toBe("Read a.ts · Read b.ts · Ran pnpm test · Read a.ts · 2 more");
  expect(callsLine([read, other, run, read, thought])).toBe(
    "Read a.ts · Read b.ts · Ran pnpm test · Read a.ts",
  );
});

test("a collapsed tool label does not repeat reports or expose arbitrary arguments", () => {
  expect(
    callsLine([
      call("inspect", { token: "private" }),
      call("mcp__yuki__finish_task", { summary: "submitted" }),
    ]),
  ).toBe("inspect · mcp__yuki__finish_task");
});

test("processSummary groups tool calls semantically and surfaces running actions and failures", () => {
  const r1 = call("read", { path: "src/a.ts" });
  const r2 = call("read", { path: "src/b.ts" });
  const r3 = call("read", { path: "src/c.ts" });
  const c1 = call("bash", { command: "pnpm lint" });
  const c2: ToolBlock = {
    ...call("bash", { command: "pnpm test" }),
    id: "c2",
    status: "failed",
  };
  const running: ToolBlock = {
    ...call("read", { path: "src/config.ts" }),
    id: "r-live",
    status: "running",
  };
  const thought: RunBlock = { type: "thinking", id: "t1", text: "checking" };

  expect(processSummary([], { live: true, status: "Working…" })).toBe(
    "Working…",
  );
  expect(processSummary([thought], { live: true })).toBe("Thinking…");
  expect(processSummary([thought], { live: false })).toBe("Thinking");
  expect(processSummary([r1], { live: false })).toBe("Read a.ts");
  expect(processSummary([r1, r2, r3, c1, c2], { live: false })).toBe(
    "Read 3 files · Ran 2 commands",
  );
  expect(processFailureCount([r1, r2, r3, c1, c2])).toBe(1);
  expect(processSummary([r1, running], { live: true })).toBe(
    "Reading config.ts…",
  );
  // Once no longer live, a trailing tool uses the settled summary instead of a live progressive verb.
  expect(processSummary([r1, running], { live: false })).toBe("Read 2 files");
});
