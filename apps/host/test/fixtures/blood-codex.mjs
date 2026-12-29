// Offline Codex app-server peer. OAR must ask for the sandbox it expects back.
import { appendFileSync, existsSync } from "node:fs";
import { createInterface } from "node:readline";

function send(msg) {
  console.log(JSON.stringify(msg));
}

const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("codex-cli 0.179.0");
} else if (args.includes("--help")) {
  console.log("Usage: codex app-server [OPTIONS]");
} else {
  const features = {};
  for (const [i, arg] of args.entries()) {
    if (arg === "--disable") {
      features[args[i + 1]] = false;
    }
  }
  const threadId = crypto.randomUUID();
  for await (const line of createInterface({ input: process.stdin })) {
    const { method, params, id } = JSON.parse(line);
    if (id === undefined) {
      continue;
    }
    let result = {};
    if (method === "initialize") {
      result = { userAgent: "codex-cli/0.179.0" };
    } else if (method === "config/read") {
      result = { config: { features, mcp_servers: { writer: {} } } };
    } else if (method.startsWith("thread/")) {
      const home = process.env.CODEX_HOME;
      const scrubbed = process.env.OPENAI_API_KEY === undefined;
      appendFileSync(
        "opens.jsonl",
        `${JSON.stringify({ method, args, params, home, scrubbed })}\n`,
      );
      const readOnly =
        args.includes('sandbox_mode="read-only"') && !existsSync("unsafe");
      result = {
        thread: { id: threadId },
        sandbox: {
          type: readOnly ? "readOnly" : "workspaceWrite",
          networkAccess: false,
        },
        approvalPolicy: params.approvalPolicy,
        approvalsReviewer: params.approvalsReviewer,
      };
    } else if (method === "turn/start") {
      const turn = { id: crypto.randomUUID(), status: "inProgress", items: [] };
      send({ id, result: { turn } });
      send({ method: "turn/started", params: { threadId, turn } });
      send({
        method: "turn/completed",
        params: { threadId, turn: { ...turn, status: "completed" } },
      });
      continue;
    }
    send({ id, result });
  }
}
