/** Vibe 3.2.3, app_server/_billing.py and _account.py. Read only the first-party
 * Vibe Code budget. Never run a prompt, a credential command or token renewal. */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Agent, get } from "node:https";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import {
  type AccountUsageReader,
  type AccountUsageSnapshot,
  utcInstantFromDate,
} from "@botiverse/oar";
import { usedRatioFromPercent } from "@yuki/client-contracts";
import {
  AccountUsageError,
  type AccountUsageFailureReason,
} from "./account-usage";

const endpoint = "https://api.mistral.ai/v1/billing/budget";

async function apiKey(env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const home =
    (env.VIBE_HOME ?? "") ||
    join((env.HOME ?? "") || (env.USERPROFILE ?? "") || homedir(), ".vibe");
  if (
    env.VIBE_CUSTOM_CONSOLE_URL !== undefined &&
    env.VIBE_CUSTOM_CONSOLE_URL !== ""
  ) {
    return;
  }
  // Never fall through to a leftover .env key when the CLI switched to OIDC.
  if (env.VIBE_AUTH_MECHANISM !== "api_key") {
    try {
      const auth = JSON.parse(
        await readFile(join(home, "auth_mechanism.json"), "utf8"),
      );
      if (auth.mechanism !== "api_key") {
        return;
      }
    } catch (error) {
      if (
        !(error instanceof Error && "code" in error && error.code === "ENOENT")
      ) {
        return;
      }
    }
  }
  const key = env.MISTRAL_API_KEY?.trim();
  if (key !== undefined && key !== "") {
    return key;
  }
  try {
    return parseEnv(
      await readFile(join(home, ".env"), "utf8"),
    ).MISTRAL_API_KEY?.trim();
  } catch {
    return undefined;
  }
}

export function projectVibeBudget(payload: unknown): AccountUsageSnapshot {
  if (!payload || typeof payload !== "object" || !("vibe_budget" in payload)) {
    throw new AccountUsageError("unreadable");
  }
  const budget = payload.vibe_budget;
  if (budget === null) {
    return { kind: "unsupported", reason: "quota_unavailable" };
  }
  if (
    !budget ||
    typeof budget !== "object" ||
    !("initial_budget" in budget) ||
    typeof budget.initial_budget !== "number" ||
    !Number.isFinite(budget.initial_budget)
  ) {
    throw new AccountUsageError("unreadable");
  }
  if (budget.initial_budget <= 0) {
    return { kind: "unsupported", reason: "quota_unavailable" };
  }
  const usedRatio = usedRatioFromPercent(
    "usage_percentage" in budget && typeof budget.usage_percentage === "number"
      ? budget.usage_percentage
      : undefined,
  );
  if (usedRatio === undefined) {
    throw new AccountUsageError("unreadable");
  }
  const resetsAt =
    "reset_at" in budget && typeof budget.reset_at === "string"
      ? utcInstantFromDate(new Date(budget.reset_at))
      : undefined;
  return {
    kind: "available",
    rateLimited:
      usedRatio === 1 &&
      "payg_enabled" in budget &&
      budget.payg_enabled === false,
    windows: [
      {
        id: "vibe-budget",
        label: "Vibe Code",
        scope: { kind: "account" },
        usedRatio,
        ...(resetsAt && { resetsAt }),
      },
    ],
  };
}

interface Reply {
  status: number;
  body: string;
}

// Node's HTTPS client does not follow redirects. Scope the system proxy to this read.
async function request(key: string, timeoutMs: number): Promise<Reply> {
  const options = { keepAlive: false, proxyEnv: process.env };
  const agent = new Agent(options);
  try {
    return await new Promise<Reply>((resolve, reject) => {
      const req = get(
        endpoint,
        {
          agent,
          signal: AbortSignal.timeout(timeoutMs),
          headers: {
            Authorization: `Bearer ${key}`,
            Accept: "application/json",
          },
        },
        (response) => {
          const status = response.statusCode ?? 0;
          let body = "";
          response.setEncoding("utf8");
          response.on("data", (chunk: string) => {
            if (status === 200) {
              body += chunk;
            }
            if (body.length > 64 * 1024) {
              response.destroy(new AccountUsageError("unreadable"));
            }
          });
          response.on("error", reject);
          response.on("end", () => {
            resolve({ status, body });
          });
        },
      );
      req.on("error", reject);
    });
  } finally {
    agent.destroy();
  }
}

function failureReason(error: unknown): AccountUsageFailureReason {
  if (error instanceof AccountUsageError) {
    return error.reason;
  }
  if (error instanceof SyntaxError) {
    return "unreadable";
  }
  if (error instanceof Error && error.name === "AbortError") {
    return "timeout";
  }
  return "provider_error";
}

export function vibeUsageReader(ask = request): AccountUsageReader {
  // Only compare keys locally. A failed first read of a different account
  // must clear the host's previous sample, including across SSH.
  let lastSuccess: string | undefined = undefined;
  return async (_installation, options = {}) => {
    const env = { ...process.env };
    for (const [name, value] of Object.entries(options.env ?? {})) {
      if (value === null) {
        delete env[name];
      } else {
        env[name] = value;
      }
    }
    const key = await apiKey(env);
    const missing = {
      kind: "reauth_required",
      reason: "credentials_missing",
    } as const;
    if (key === undefined || key === "") {
      return missing;
    }
    const fingerprint = createHash("sha256").update(key).digest("hex");
    try {
      const { status, body } = await ask(key, options.timeoutMs ?? 10_000);
      if ((await apiKey(env)) !== key) {
        return missing;
      }
      if (status === 401) {
        return { kind: "reauth_required", reason: "credentials_rejected" };
      }
      if (status === 403) {
        return { kind: "reauth_required", reason: "scope_missing" };
      }
      if (status === 429) {
        throw new AccountUsageError("rate_limited");
      }
      if (status !== 200) {
        throw new AccountUsageError("provider_error");
      }
      const snapshot = projectVibeBudget(JSON.parse(body));
      if (snapshot.kind === "available") {
        lastSuccess = fingerprint;
      }
      return snapshot;
    } catch (error) {
      throw new AccountUsageError(
        failureReason(error),
        fingerprint !== lastSuccess || (await apiKey(env)) !== key,
      );
    }
  };
}
