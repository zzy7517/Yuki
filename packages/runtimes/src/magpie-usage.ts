/** Read only Magpie's last saved cards (provider/quota_last.go). Running "quota"
 * may contact vendors, refresh credentials or start plugins. Never execute it.
 *
 * A reading answers one of three things: Magpie is not there (`null`); it is there, and nothing
 * it saved can be shown (`{}`); or its saved cards are there and could not be read
 * (`{ unread: true }`). The last is not the one before: whether there are cards is not known. */
import { access, readFile, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { utcInstantFromDate, type AccountUsageWindow } from "@botiverse/oar";
import {
  SUBSCRIPTION_SOURCES,
  usedRatioFromPercent,
  type SubscriptionSource,
} from "@yuki/client-contracts";
import {
  CURSOR_MODELS_POOL,
  CURSOR_OTHER_MODELS_POOL,
} from "./cursor-account-usage";

export type MagpieCards = Partial<
  Record<
    SubscriptionSource,
    {
      sampledAt: number;
      windows: AccountUsageWindow[];
    }
  >
>;

/** The saved cards are there and could not be read. */
export interface MagpieUnread {
  unread: true;
}

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Fields)
    : {};

function instant(value: unknown): number {
  return typeof value === "string" ? Date.parse(value) : NaN;
}

// Keep the saved-file freshness check independent of the bar's polling interval.
const cardMaxAgeMs = 5 * 60_000;
const hour = 3_600_000;
// Go time.Duration in saved spans is in nanoseconds. resetSecs is time left.
function quotaDuration(span: Fields, name: string): number | undefined {
  if (typeof span.span === "number" && span.span > 0) {
    return span.span / 1e6;
  }
  if (/^5 (hours|hrs)$/iu.test(name)) {
    return 5 * hour;
  }
  return /^7 days$/iu.test(name) ? 168 * hour : undefined;
}

function quotaWindow(
  source: SubscriptionSource,
  entry: Fields,
  span: Fields,
  now: number,
): AccountUsageWindow | undefined {
  const usedRatio = usedRatioFromPercent(
    typeof entry.used === "number" ? entry.used : undefined,
  );
  if (
    usedRatio === undefined ||
    entry.unlimited ||
    entry.text ||
    entry.balance != null ||
    entry.notReadSince ||
    entry.lane
  ) {
    return;
  }
  const reset = instant(entry.resetsAt);
  if (
    entry.resetsAt !== null &&
    entry.resetsAt !== undefined &&
    !(reset > now)
  ) {
    return;
  }
  const resetsAt = utcInstantFromDate(new Date(reset));
  const name = typeof entry.name === "string" ? entry.name : "";
  const durationMs = quotaDuration(span, name);
  let scope: AccountUsageWindow["scope"] = { kind: "account" };
  if (source === "cursor") {
    if (name !== CURSOR_MODELS_POOL && name !== CURSOR_OTHER_MODELS_POOL) {
      return;
    }
    scope = { kind: "models", name };
  } else if (source === "antigravity") {
    if (Boolean(span.model) || durationMs === undefined || durationMs === 0) {
      return;
    }
    const group = entry.pool;
    if (group === "Gemini" || group === "Gemini Models") {
      scope = { kind: "models", name: "Gemini Models" };
    } else if (
      group === "Claude & GPT" ||
      group === "Claude/GPT" ||
      group === "Claude and GPT models"
    ) {
      scope = { kind: "models", name: "Claude and GPT models" };
    } else {
      return;
    }
  } else {
    if (
      Boolean(entry.aside) ||
      Boolean(span.aside) ||
      durationMs === undefined ||
      durationMs === 0
    ) {
      return;
    }
    if (span.model) {
      if (
        typeof span.model !== "string" ||
        !/^(?:opus|sonnet|fable|gpt-[a-z0-9.-]{1,24})$/iu.test(span.model)
      ) {
        return;
      }
      scope = { kind: "model", name: span.model };
    }
  }
  return {
    scope,
    usedRatio,
    label: scope.kind === "models" ? scope.name : "Limit",
    ...(durationMs && { durationMs }),
    ...(resetsAt && { resetsAt }),
  };
}

/** Never combine two accounts, infer a pool from costs, or publish the cache keys. */
export function projectMagpie(cache: unknown, now: number): MagpieCards {
  const result: MagpieCards = {};
  const entries = Object.values(fields(cache)).map(fields);
  for (const source of SUBSCRIPTION_SOURCES) {
    // Vibe's allowance comes from its native billing API only.
    if (source === "vibe") {
      continue;
    }
    const matching = entries.filter(
      (e) =>
        fields(e.quota).provider ===
        (source === "antigravity" ? "agy-cli" : source),
    );
    const entry = matching[0];
    if (matching.length !== 1 || !entry) {
      continue;
    }
    const q = fields(entry.quota);
    const sampledAt = instant(q.readAt ?? entry.at);
    if (
      !(sampledAt <= now && now - sampledAt < cardMaxAgeMs) ||
      q.error ||
      q.readError ||
      !Array.isArray(q.windows)
    ) {
      continue;
    }
    const spans = Array.isArray(entry.spans) ? entry.spans : [];
    const windows: AccountUsageWindow[] = [];
    for (const [i, value] of q.windows.entries()) {
      const window = quotaWindow(source, fields(value), fields(spans[i]), now);
      if (window) {
        windows.push(window);
      }
    }
    if (windows.length > 0) {
      result[source] = { sampledAt, windows };
    }
  }
  return result;
}

/** null means not detected. Detection alone never opens the saved readings. */
export async function magpieCards(
  enabled: boolean,
  env = process.env,
): Promise<MagpieCards | MagpieUnread | null> {
  const home = (env.HOME ?? "") || (env.USERPROFILE ?? "") || homedir();
  const config =
    (env.XDG_CONFIG_HOME ?? "") ||
    ((process.platform === "win32" ? env.APPDATA : undefined) ?? "") ||
    join(home, ".config");
  const file = join(config, "magpie", "quotas.json");
  const info = await stat(file).catch((error: unknown) => {
    // No file there is nothing to read; a file that cannot even be looked at may be one.
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? error.code
        : undefined;
    return code === "ENOENT" || code === "ENOTDIR"
      ? undefined
      : Promise.reject(error);
  });
  if (info?.isFile() !== true) {
    const executable = process.platform === "win32" ? "magpie.exe" : "magpie";
    for (const dir of (env.PATH ?? "").split(delimiter)) {
      if (!isAbsolute(dir)) {
        continue;
      }
      if (
        await access(join(dir, executable), constants.X_OK).then(
          () => true,
          () => false,
        )
      ) {
        return {};
      }
    }
    return null;
  }
  // Not asked for (the switch is off): nothing is read, which is not a reading that failed.
  if (!enabled) {
    return {};
  }
  const unread: MagpieUnread = { unread: true };
  if (info.size > 4 * 1024 * 1024) {
    return unread;
  }
  try {
    return projectMagpie(JSON.parse(await readFile(file, "utf8")), Date.now());
  } catch {
    // There, and not as it should be (cut short while it was being saved): not read.
    return unread;
  }
}
