import type { McpHealth, McpServerView, McpWhy } from "@yuki/client-contracts";
import { uiText } from "../../../i18n";

/**
 * How a server's last check went, in the words its row says: a count of tools, or what kept it
 * from answering. Pure, but for the words.
 */

export type StatusTone = "ok" | "warning" | "red" | "neutral";

export interface Status {
  label: string;
  tone: StatusTone;
  /** It is being asked now: its dot breathes. */
  busy?: boolean;
}

type MessageKey = Parameters<typeof uiText>[0];

const whyKey = {
  notfound: "mcpWhyNotfound",
  exited: "mcpWhyExited",
  timeout: "mcpWhyTimeout",
  http: "mcpWhyHttp",
  refused: "mcpWhyRefused",
  unreachable: "mcpWhyUnreachable",
  protocol: "mcpWhyProtocol",
  auth: "mcpNeedsSignIn",
  stopped: "mcpWhyStopped",
} as const satisfies Record<McpWhy, MessageKey>;

type Failed = Extract<McpHealth, { state: "error" }>;

/** Why a server could not be asked, shortly: the status says one thing and its detail says the rest. */
function whyWords(health: Failed): string {
  switch (health.why) {
    case "http":
      return uiText("mcpWhyHttp", { code: health.code ?? "?" });
    case "exited":
      return health.code === undefined
        ? uiText("mcpWhyExited")
        : uiText("mcpWhyExitedCode", { code: health.code });
    case "timeout":
      return health.waited === undefined
        ? uiText("mcpWhyTimeout")
        : uiText("mcpWhyTimeoutFor", {
            seconds: Math.max(1, Math.round(health.waited / 1000)),
          });
    default:
      return uiText(whyKey[health.why]);
  }
}

/** What the row says of its server now. */
export function statusOf(server: McpServerView): Status {
  if (server.checking) {
    return { label: uiText("mcpChecking"), tone: "neutral", busy: true };
  }
  if (!server.enabled) {
    return { label: uiText("mcpOff"), tone: "neutral" };
  }
  if (server.signIn?.state === "waiting") {
    return { label: uiText("mcpSigningIn"), tone: "neutral", busy: true };
  }
  const health = server.health;
  if (health?.state === "ok") {
    return {
      label: uiText(health.tools === 1 ? "mcpOneTool" : "mcpToolCount", {
        count: health.tools,
      }),
      tone: "ok",
    };
  }
  if (health?.state === "auth" || server.auth === "needs_login") {
    return { label: uiText("mcpNeedsSignIn"), tone: "warning" };
  }
  if (health?.state === "error") {
    return { label: whyWords(health), tone: "red" };
  }
  return { label: uiText("mcpCheck"), tone: "neutral" };
}

/**
 * What the status leaves out, for the list the status opens: the system's own words where there
 * are any, or what the server calls itself and how long it took; undefined when there is nothing.
 */
export function detailOf(server: McpServerView): string | undefined {
  const health = server.health;
  if (health === null) {
    return undefined;
  }
  if (health.state === "auth") {
    return health.detail;
  }
  if (health.state === "error") {
    return health.detail;
  }
  return [
    health.name ?? server.name,
    health.version === null ? "" : health.version,
    uiText("mcpTook", { ms: health.ms }),
  ]
    .filter((part) => part !== "")
    .join(" · ");
}
