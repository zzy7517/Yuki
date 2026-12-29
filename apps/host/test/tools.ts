/*
 * The host's tools as a scripted model reaches them: over the MCP server its session was
 * opened with, by the real contract (`tools/list`, `tools/call`). What a test reads here is what
 * a runtime's model would be answered, not what the model says it did.
 */
import type { TaskToolServer } from "../src/sessions";
import type { ScriptedTurn } from "./fixtures/oar-free-testing";

/** The host's tools of one session. */
export interface Tools {
  /** Call one, and give what it said, and whether that was a refusal. */
  call(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ text: string; refused: boolean }>;
  /** What the server lists. */
  names(): Promise<string[]>;
}

/**
 * The tools of the session a scripted turn runs in: undefined for a session that was opened
 * without the host's tools.
 */
export async function toolsOf(turn: ScriptedTurn): Promise<Tools | undefined> {
  const server = turn.options.mcpServers?.[0];
  if (server === undefined) {
    return undefined;
  }
  if (!("url" in server)) {
    throw new Error("the host's tools were not served over http");
  }
  return toolsAt(server);
}

export function toolsAt(server: TaskToolServer["server"]) {
  let id = 0;
  const ask = async <T>(
    method: string,
    params: Record<string, unknown>,
  ): Promise<T> => {
    const response = await fetch(server.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(server.headers ?? {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    });
    if (response.status !== 200) {
      throw new Error(`the tools' server answered ${response.status}`);
    }
    const reply = (await response.json()) as {
      result: T;
      error?: { message: string } | undefined;
    };
    if (reply.error !== undefined) {
      throw new Error(reply.error.message);
    }
    return reply.result;
  };
  return {
    list: async () =>
      ask<{
        tools: {
          name: string;
          description: string;
          inputSchema: { properties: Record<string, unknown> };
        }[];
      }>("tools/list", {}),
    initialize: async () => ask<{ instructions?: string }>("initialize", {}),
    async call(name: string, args: Record<string, unknown>) {
      const result = await ask<{
        content: { type: string; text?: string | undefined }[];
        isError?: boolean | undefined;
      }>("tools/call", { name, arguments: args });
      return {
        text: result.content
          .map((part) => (part.type === "text" ? (part.text ?? "") : ""))
          .join("\n"),
        refused: result.isError === true,
      };
    },
    async names() {
      const listed = await ask<{ tools: { name: string }[] }>("tools/list", {});
      return listed.tools.map((one) => one.name);
    },
  };
}
