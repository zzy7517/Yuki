/** Passive reads ask only the local gateway cache or quotas.json. Only a
 * targeted refresh may ask Magpie to contact a vendor. Never run its CLI. */
import { isList, isRecord, parseJson } from "@yuki/json";
import { cardId, gatewayCards } from "./magpie-gateway";
import { access, readFile, stat } from "node:fs/promises";
import { constants, type Stats } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { utcInstantFromDate, type AccountUsageWindow } from "@botiverse/oar";
import {
  SUBSCRIPTION_SOURCES,
  subscriptionBrand,
  usedRatioFromPercent,
  type NativeSubscriptionSource,
  type SubscriptionSource,
} from "@yuki/client-contracts";
import {
  CURSOR_MODELS_POOL,
  CURSOR_OTHER_MODELS_POOL,
} from "./cursor-account-usage";

export interface MagpieCard {
  label?: string;
  brandId?: string;
  sampledAt: number;
  windows: AccountUsageWindow[];
  cardId?: string;
}

export type MagpieCards = Partial<
  Record<NativeSubscriptionSource, MagpieCard>
> & {
  accounts?: (MagpieCard & { cardId: string; label: string })[];
};

/** The saved cards are there and could not be read. */
export interface MagpieUnread {
  unread: true;
}

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields => (isRecord(value) ? value : {});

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
    return undefined;
  }
  const reset = instant(entry.resetsAt);
  if (
    entry.resetsAt !== null &&
    entry.resetsAt !== undefined &&
    !(reset > now)
  ) {
    return undefined;
  }
  const resetsAt = utcInstantFromDate(new Date(reset));
  const name = typeof entry.name === "string" ? entry.name : "";
  const durationMs = quotaDuration(span, name);
  let scope: AccountUsageWindow["scope"] = { kind: "account" };
  if (source === "magpie") {
    const label = publicLabel(name);
    if (
      !label ||
      Boolean(entry.aside) ||
      Boolean(span.aside) ||
      Boolean(entry.family)
    ) {
      return undefined;
    }
    const group = publicLabel(entry.pool);
    return {
      id: label,
      label,
      scope: group ? { kind: "models", name: group } : scope,
      usedRatio,
      ...(durationMs !== undefined && { durationMs }),
      ...(resetsAt && { resetsAt }),
    };
  }
  if (source === "cursor") {
    if (name !== CURSOR_MODELS_POOL && name !== CURSOR_OTHER_MODELS_POOL) {
      return undefined;
    }
    scope = { kind: "models", name };
  } else if (source === "antigravity") {
    if (Boolean(span.model) || durationMs === undefined || durationMs === 0) {
      return undefined;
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
      return undefined;
    }
  } else {
    if (
      Boolean(entry.aside) ||
      Boolean(span.aside) ||
      durationMs === undefined ||
      durationMs === 0
    ) {
      return undefined;
    }
    if (span.model) {
      if (
        typeof span.model !== "string" ||
        !/^(?:opus|sonnet|fable|gpt-[a-z0-9.-]{1,24})$/iu.test(span.model)
      ) {
        return undefined;
      }
      scope = { kind: "model", name: span.model };
    }
  }
  return {
    scope,
    usedRatio,
    label: scope.kind === "models" ? scope.name : "Limit",
    ...(durationMs !== undefined && { durationMs }),
    ...(resetsAt && { resetsAt }),
  };
}

// Account names, emails, keys and arbitrary provider diagnostics stay local.
function publicLabel(value: unknown): string {
  if (typeof value !== "string") {
    return "";
  }
  const label = value.trim();
  return /^[\p{L}\p{N} .·()_:/&+-]{1,48}$/u.test(label) &&
    !/(?:bearer|token|secret|sk-|[a-z0-9_-]{28}|\d{8})/iu.test(label)
    ? label
    : "";
}

function providerLabel(provider: string): string {
  if (provider === "zhipu") {
    return "智谱 GLM";
  }
  if (provider === "zai") {
    return "Z.ai";
  }
  return provider.charAt(0).toUpperCase() + provider.slice(1);
}

interface QuotaRow {
  quota: Fields;
  sampledAt: number;
  spans: unknown[];
}

// Both formats supply one metadata entry per window. Compare the actual
// sample time even when a saved file was rewritten more recently.
function quotaRow(quota: Fields, saved?: Fields): QuotaRow {
  const spans = saved?.spans ?? quota.routing;
  return {
    quota,
    sampledAt: instant(quota.asOf ?? quota.readAt ?? saved?.at),
    spans: isList(spans) ? spans : [],
  };
}

/** Keep matching single accounts on the existing native path. Additional
 * accounts are separate cards and can never supply a native profile. */
export function projectMagpie(cache: unknown, now: number): MagpieCards {
  return projectCards(
    Object.values(fields(cache)).map((value) => {
      const saved = fields(value);
      return quotaRow(fields(saved.quota), saved);
    }),
    now,
    false,
  );
}

function projectCards(
  entries: QuotaRow[],
  now: number,
  gateway: boolean,
): MagpieCards {
  const result: MagpieCards = {};
  const groups = Map.groupBy(entries, (entry) =>
    publicLabel(entry.quota.provider),
  );
  for (const [provider, rows] of groups) {
    // The native Vibe reader owns Mistral. A Magpie card may also include
    // the separate Studio API budget, which must not stand for Vibe usage.
    if (
      !provider ||
      provider === "vibe" ||
      provider === "mistral" ||
      provider === "mistral-vibe"
    ) {
      continue;
    }
    const native = SUBSCRIPTION_SOURCES.find(
      (one) => (one === "antigravity" ? "agy-cli" : one) === provider,
    );
    // A file may contain several historical rows for one account. Keep
    // the newest, and never infer a default login from an ambiguous set.
    const unique = new Map<string, QuotaRow>();
    for (const row of rows) {
      const id = cardId(row.quota);
      const previous = unique.get(id);
      if (
        !previous ||
        !Number.isFinite(previous.sampledAt) ||
        row.sampledAt > previous.sampledAt
      ) {
        unique.set(id, row);
      }
    }
    if (native && rows.length > 1 && unique.size === 1) {
      continue;
    }
    const source = native && rows.length === 1 ? native : "magpie";
    const ordered = [...unique].toSorted(([a], [b]) => a.localeCompare(b));
    for (const [index, [id, entry]] of ordered.entries()) {
      const { quota: q, sampledAt, spans } = entry;
      if (
        !(sampledAt <= now) ||
        ((!gateway || source !== "magpie") &&
          now - sampledAt >= cardMaxAgeMs) ||
        Boolean(q.error) ||
        Boolean(q.readError) ||
        !isList(q.windows)
      ) {
        continue;
      }
      const windows: AccountUsageWindow[] = [];
      for (const [i, value] of q.windows.entries()) {
        const window = quotaWindow(
          source,
          fields(value),
          fields(spans[i]),
          now,
        );
        if (window) {
          windows.push(window);
        }
      }
      if (windows.length === 0) {
        continue;
      }
      if (source !== "magpie") {
        result[source] = {
          sampledAt,
          windows,
          ...(gateway && { cardId: id }),
        };
      } else {
        const name = providerLabel(provider);
        const brandId = subscriptionBrand(provider, q.icon);
        (result.accounts ??= []).push({
          ...(brandId !== undefined && { brandId }),
          cardId: id,
          label: unique.size > 1 ? `${name} · ${index + 1}` : name,
          sampledAt,
          windows,
        });
      }
    }
  }
  return result;
}

async function fileInfo(file: string): Promise<Stats | undefined> {
  try {
    return await stat(file);
  } catch (error) {
    if (
      isRecord(error) &&
      (error.code === "ENOENT" || error.code === "ENOTDIR")
    ) {
      return undefined;
    }
    throw error;
  }
}

/** null means not detected. Detection alone never opens the saved readings. */
export async function magpieCards(
  enabled: boolean,
  env = process.env,
  refreshId?: string,
): Promise<MagpieCards | MagpieUnread | null> {
  const home = (env.HOME ?? "") || (env.USERPROFILE ?? "") || homedir();
  const config = (env.XDG_CONFIG_HOME ?? "") || join(home, ".config");
  const gateway = join(config, "magpie", "gateway.json");
  const listener = await fileInfo(gateway);
  const detected = listener?.isFile() === true;
  if (detected) {
    if (!enabled) {
      return {};
    }
    try {
      if (listener.size > 8192) {
        throw new Error("Invalid gateway record");
      }
      const cards = await gatewayCards(gateway, refreshId);
      return projectCards(
        cards.map((quota) => quotaRow(quota)),
        Date.now(),
        true,
      );
    } catch {
      // A stopped gateway may still have recent saved readings.
      if (refreshId !== undefined) {
        return { unread: true };
      }
    }
  }
  // Keep older Windows installations that saved quotas under APPDATA readable.
  let file = join(config, "magpie", "quotas.json");
  if (
    process.platform === "win32" &&
    (env.XDG_CONFIG_HOME ?? "") === "" &&
    env.APPDATA !== undefined &&
    env.APPDATA !== "" &&
    !detected &&
    (await fileInfo(file)) === undefined
  ) {
    file = join(env.APPDATA, "magpie", "quotas.json");
  }
  const info = await fileInfo(file);
  if (info?.isFile() !== true) {
    if (detected) {
      return { unread: true };
    }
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
    const cache = parseJson(await readFile(file, "utf8"));
    return isRecord(cache) ? projectMagpie(cache, Date.now()) : unread;
  } catch {
    // There, and not as it should be (cut short while it was being saved): not read.
    return unread;
  }
}
