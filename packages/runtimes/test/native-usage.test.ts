import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { codexRequests } from "../src/native-usage";

async function read(...events: object[]) {
  const dir = mkdtempSync(join(tmpdir(), "native-usage-"));
  try {
    const file = join(dir, "session.jsonl");
    const rows = [
      { type: "session_meta", payload: { id: "thread" } },
      ...events,
    ];
    writeFileSync(
      file,
      rows
        .map((row) =>
          JSON.stringify({ timestamp: "2026-12-01T00:00:00Z", ...row }),
        )
        .join("\n"),
    );
    return await codexRequests(file, "thread", null);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}

const usage = { input_tokens: 100, output_tokens: 5 };
const details = "x".repeat(550);
const record = { response_id: "r", usage, details };
const info = { total_token_usage: usage };

it("counts named responses even if the top-level type follows a long payload", async () => {
  const rows = await read({ payload: record, type: "token_usage_record" });
  expect(rows.map((row) => row.tokens)).toEqual([{ input: 100, output: 5 }]);
});

it("counts events even if the nested type follows a long payload", async () => {
  const rows = await read({
    type: "event_msg",
    payload: { info, details, type: "token_count" },
  });
  expect(rows.map((row) => row.tokens)).toEqual([{ input: 100, output: 5 }]);
});

it("only pairs observations in their own turn and consumes a delta once", async () => {
  const rows = await read(
    { type: "turn_context", payload: { turn_id: "first" } },
    { type: "event_msg", payload: { type: "token_count", info } },
    { type: "turn_context", payload: { turn_id: "second" } },
    {
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: { input_tokens: 230, output_tokens: 15 },
        },
      },
    },
    { type: "token_usage_record", payload: record },
    {
      type: "token_usage_record",
      payload: {
        response_id: "s",
        usage: { input_tokens: 25, output_tokens: 4 },
      },
    },
  );
  expect(
    rows.map((row) => [
      row.turn,
      row.source,
      row.tokens.input,
      row.tokens.output,
    ]),
  ).toEqual([
    ["second", "response", 100, 5],
    ["second", "response", 25, 4],
    ["first", "delta", 100, 5],
    ["second", "delta", 5, 1],
  ]);
});
