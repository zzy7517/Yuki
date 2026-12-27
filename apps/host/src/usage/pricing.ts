/*
 * Model pricing catalog: USD per 1,000,000 tokens.
 *
 * Rules follow magpie's ledger (internal/catalog/catalog.go, MIT):
 * - Input, output, cache read, and cache write are priced separately.
 * - Anthropic 1-hour cache write defaults to 2× input when 5-minute cache write is present.
 * - Reasoning tokens are part of output and are never double-counted.
 * - Context-length tiers apply to the whole request based on prompt tokens (input + cacheRead + cacheWrite).
 * - Normalized matching handles routing prefixes, Bedrock inference profiles, `:tag`/`(variant)`/`[1m]`
 *   qualifiers, `-latest`, dot/dash equivalence (`4.6` ↔ `4-6`), and snapshot dates (`-20250929`, `-1017`),
 *   while NEVER performing unbounded prefix guessing: unknown models stay `cost = 0, priceKnown = false`.
 * - User custom price overrides take precedence over the models.dev catalog.
 * - Provider-reported cost takes precedence when positive and finite.
 */
import type { CustomModelPrice } from "@yuki/client-contracts";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

export const MODELS_DEV_URL = "https://models.dev/api.json";

export interface PriceTier {
  readonly above: number;
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly cacheWrite1h: number;
}

export interface ModelPrice {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly cacheWrite1h: number;
  readonly tiers?: readonly PriceTier[] | undefined;
}

export interface TokenCounts {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly cacheWrite1h?: number | undefined;
  /** Part of `output`; accepted for convenience and never added on top of `output`. */
  readonly reasoning?: number | undefined;
}

export interface PricedResult {
  readonly cost: number;
  readonly priceKnown: boolean;
  /** Net USD saved by prompt caching relative to plain input rate (additive across rows). */
  readonly cacheSavings: number;
}

/** Map oar runtime / gateway / routing ids to their canonical models.dev provider id. */
const RUNTIME_PROVIDER_ALIAS: Readonly<Record<string, string>> = {
  claude: "anthropic",
  codex: "openai",
  gemini: "google",
  vibe: "mistral",
  mistral: "mistral",
  grok: "xai",
  qwen: "alibaba",
  deepseek: "deepseek",
  "deepseek-ai": "deepseek",
  zhipu: "zhipuai",
  "z-ai": "zai",
  bedrock: "amazon-bedrock",
  vertex: "google-vertex",
};

/** Known provider/runtime/gateway prefixes that may appear before `:` in `provider:model` form. */
const KNOWN_COLON_PREFIXES = new Set([
  "anthropic",
  "openai",
  "google",
  "claude",
  "codex",
  "gemini",
  "vibe",
  "mistral",
  "cursor",
  "grok",
  "xai",
  "qwen",
  "alibaba",
  "deepseek",
  "zhipu",
  "zhipuai",
  "zai",
  "z-ai",
  "openrouter",
  "bedrock",
  "amazon-bedrock",
  "vertex",
  "google-vertex",
  "hf",
  "pi",
  "acp",
  "togetherai",
  "fireworks",
  "groq",
  "cerebras",
  "opencode",
]);

/** Router placeholder IDs that are never a real model. */
const ROUTER_IDS = new Set(["default", "auto", "free"]);

/** Bedrock inference profile geographic prefixes (`us.anthropic.claude-...`). */
const BEDROCK_GEO_PREFIXES = [
  "global.",
  "us-gov.",
  "us.",
  "eu.",
  "apac.",
  "jp.",
  "au.",
  "ca.",
  "in.",
] as const;

/** Maker prefixes used inside Bedrock model IDs (`anthropic.claude-...`). */
const BEDROCK_MAKER_PREFIXES = [
  "anthropic.",
  "openai.",
  "meta.",
  "mistral.",
  "deepseek.",
  "cohere.",
  "amazon.",
  "zai.",
  "zhipu.",
  "qwen.",
  "google.",
] as const;

/** Valid calendar snapshot date suffixes: `-20250929`, `-2024-11-20`, `@20250929`, `-1017`, `-261017`. */
const DATE_SUFFIX_RE =
  /(?:[-@](?:20[0-9]{2}-?(?:0[1-9]|1[0-2])-?(?:0[1-9]|[12][0-9]|3[01]))|-(?:(?:2[3-9])?(?:0[1-9]|1[0-2])(?:0[1-9]|[12][0-9]|3[01])))$/u;

/** Trailing context window mark (`[1m]`, `[200k]`, `[1.5m]`). */
const WINDOW_MARK_RE = /\[[0-9]+(?:\.[0-9]+)?[km]\]$/iu;

/** Trailing parenthetical variant (`(high)`, `(thinking)`, `(xhigh)`). */
const PAREN_VARIANT_RE = /\s*\([^()]+\)$/u;

/** Bedrock version suffix (`-v1:0`, `-v1`, `-v2:0`). */
const BEDROCK_VERSION_RE = /-v[0-9]+(?::[0-9]+)?$/u;

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;
}

function pos(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}

function samePrice(a: ModelPrice, b: ModelPrice): boolean {
  return (
    Math.abs(a.input - b.input) < 1e-12 &&
    Math.abs(a.output - b.output) < 1e-12 &&
    Math.abs(a.cacheRead - b.cacheRead) < 1e-12 &&
    Math.abs(a.cacheWrite - b.cacheWrite) < 1e-12 &&
    Math.abs(a.cacheWrite1h - b.cacheWrite1h) < 1e-12
  );
}

/** Normalize a provider / runtime alias to its canonical models.dev id. */
export function canonicalProvider(provider: string): string {
  const clean = provider.trim().toLowerCase();
  return RUNTIME_PROVIDER_ALIAS[clean] ?? clean;
}

/** Replace dots with dashes (`4.6` -> `4-6`, `v4.1` -> `v4-1`). */
export function dashedModelId(id: string): string {
  return id.replaceAll(".", "-");
}

/** Strip a bounded calendar snapshot date suffix (`-20250929`, `-2024-11-20`, `@20250929`, `-1017`). */
export function stripDateSuffix(id: string): string {
  const stripped = id.replace(DATE_SUFFIX_RE, "");
  // Never strip down to an empty string or a bare word without structure.
  return stripped.length >= 2 ? stripped : id;
}

/** Strip Bedrock inference-profile geography, maker prefix, and `-vN:N` version suffix. */
function stripBedrockFraming(id: string): { bare: string; maker?: string } {
  let s = id;
  for (const geo of BEDROCK_GEO_PREFIXES) {
    if (s.startsWith(geo) && s.indexOf(".", geo.length) > 0) {
      s = s.slice(geo.length);
      break;
    }
  }
  let maker: string | undefined;
  for (const pre of BEDROCK_MAKER_PREFIXES) {
    if (s.startsWith(pre)) {
      maker = canonicalProvider(pre.slice(0, -1));
      s = s.slice(pre.length);
      break;
    }
  }
  s = s.replace(BEDROCK_VERSION_RE, "");
  return maker === undefined ? { bare: s } : { bare: s, maker };
}

/**
 * Parse a raw `(provider, model)` pair into its structured components without unbounded guessing.
 * Strips routing prefixes (`zhipu/`, `anthropic:`), context marks (`[1m]`), parenthetical variants
 * (`(high)`), colon tags (`:high`, `:thinking`), and Bedrock inference-profile framing.
 */
export function normalizeModelQuery(
  provider: string,
  model: string,
  knownProviders?: ReadonlySet<string>,
): {
  readonly rawModel: string;
  readonly bare: string;
  readonly providers: readonly string[];
} {
  let s = model.trim().toLowerCase();
  const rawModel = s;
  const providerList: string[] = [];
  const pushProvider = (p: string | undefined): void => {
    if (p === undefined || p === "") {
      return;
    }
    const clean = p.trim().toLowerCase();
    if (!clean) {
      return;
    }
    const mapped = canonicalProvider(clean);
    if (!providerList.includes(mapped)) {
      providerList.push(mapped);
    }
    if (!providerList.includes(clean)) {
      providerList.push(clean);
    }
  };

  // Strip trailing context window mark `[1m]` / `[200k]` and parenthetical variant `(high)`.
  let changed = true;
  while (changed) {
    changed = false;
    const noWin = s.replace(WINDOW_MARK_RE, "").trim();
    if (noWin !== s && noWin !== "") {
      s = noWin;
      changed = true;
    }
    const noParen = s.replace(PAREN_VARIANT_RE, "").trim();
    if (noParen !== s && noParen !== "") {
      s = noParen;
      changed = true;
    }
  }

  // Handle leading `provider:rest` (e.g. `anthropic:claude-opus-5`, `hf:deepseek-ai/...`).
  const firstColon = s.indexOf(":");
  if (firstColon > 0) {
    const prefix = s.slice(0, firstColon);
    const rest = s.slice(firstColon + 1);
    const slashBeforeColon = prefix.includes("/");
    if (
      !slashBeforeColon &&
      rest !== "" &&
      (KNOWN_COLON_PREFIXES.has(prefix) || knownProviders?.has(prefix) === true)
    ) {
      pushProvider(prefix);
      s = rest;
    }
  }

  // Strip routing `/` prefix(es) (e.g. `zhipu/glm-5.4:high`, `openrouter/anthropic/claude-sonnet-4.5`).
  const lastSlash = s.lastIndexOf("/");
  if (lastSlash > 0) {
    const route = s.slice(0, lastSlash);
    const routeSegs = route.split("/").filter(Boolean);
    const leafProvider = routeSegs[routeSegs.length - 1];
    pushProvider(leafProvider);
    if (routeSegs.length > 1) {
      pushProvider(routeSegs[0]);
    }
    s = s.slice(lastSlash + 1);
  }

  // Strip Bedrock geo/maker/`-v1:0` framing before trailing `:tag` stripping so `-v1:0` doesn't
  // leave behind `-v1`.
  const bedrock = stripBedrockFraming(s);
  if (bedrock.maker !== undefined) {
    pushProvider(bedrock.maker);
  }
  s = bedrock.bare;

  // Strip trailing `:tag` variant qualifier (`:high`, `:thinking`, `:free`, `:exacto`, etc.).
  const colon = s.indexOf(":");
  if (colon > 0) {
    s = s.slice(0, colon);
  }

  // Re-strip window mark / parens in case they preceded `:tag`.
  s = s
    .replace(WINDOW_MARK_RE, "")
    .replace(PAREN_VARIANT_RE, "")
    .replace(BEDROCK_VERSION_RE, "")
    .trim();

  // Add the caller's provider after any explicit inline route/maker provider.
  pushProvider(provider);

  return { rawModel, bare: s, providers: providerList };
}

/** Generate bounded normalized candidate keys from a bare model id (no unbounded prefix chops). */
function normalizedCandidates(bare: string): string[] {
  const out: string[] = [];
  const add = (value: string): void => {
    if (value !== "" && !out.includes(value)) {
      out.push(value);
    }
  };
  const noLatest = bare.endsWith("-latest")
    ? bare.slice(0, -"-latest".length)
    : bare;
  const bases = noLatest !== bare ? [bare, noLatest] : [bare];

  for (const b of bases) {
    add(b);
    add(dashedModelId(b));
    const snap = stripDateSuffix(b);
    if (snap !== b) {
      add(snap);
      add(dashedModelId(snap));
    }
    const dashedSnap = stripDateSuffix(dashedModelId(b));
    if (dashedSnap !== dashedModelId(b)) {
      add(dashedSnap);
    }
  }
  return out;
}

/** Fill Anthropic's 1-hour cache write rate (2× input) when a 5-minute write rate is present. */
export function withOneHourFor(modelId: string, price: ModelPrice): ModelPrice {
  if (
    price.cacheWrite <= 0 ||
    price.cacheWrite1h > 0 ||
    !modelId.toLowerCase().includes("claude")
  ) {
    return price;
  }
  const tiers = price.tiers?.map((t) =>
    t.cacheWrite1h > 0 ? t : { ...t, cacheWrite1h: 2 * t.input },
  );
  return {
    ...price,
    cacheWrite1h: 2 * price.input,
    ...(tiers === undefined ? {} : { tiers }),
  };
}

/** Select the flat rate for a request whose total prompt tokens are `promptTokens`. */
export function priceAt(price: ModelPrice, promptTokens: number): ModelPrice {
  let flat: ModelPrice = price;
  if (price.tiers !== undefined) {
    for (const t of price.tiers) {
      if (promptTokens > t.above) {
        flat = {
          input: t.input,
          output: t.output,
          cacheRead: t.cacheRead,
          cacheWrite: t.cacheWrite,
          cacheWrite1h: t.cacheWrite1h,
        };
      }
    }
  }
  return flat;
}

/** Compute USD cost for a single request. Reasoning is part of output and not added again. */
export function computeCost(price: ModelPrice, tokens: TokenCounts): number {
  const input = Math.max(0, tokens.input);
  const output = Math.max(0, tokens.output);
  const cacheRead = Math.max(0, tokens.cacheRead);
  const cacheWrite = Math.max(0, tokens.cacheWrite);
  const cacheWrite1h = Math.min(
    Math.max(tokens.cacheWrite1h ?? 0, 0),
    cacheWrite,
  );
  const f = priceAt(price, input + cacheRead + cacheWrite);
  const oneHour = f.cacheWrite1h > 0 ? f.cacheWrite1h : f.cacheWrite;
  return (
    (input * f.input +
      output * f.output +
      cacheRead * f.cacheRead +
      (cacheWrite - cacheWrite1h) * f.cacheWrite +
      cacheWrite1h * oneHour) /
    1e6
  );
}

/**
 * Compute net USD saved by prompt caching for a single request relative to paying the full input
 * rate on cached reads, net of any cache-write premium above plain input. Additive across requests.
 */
export function computeCacheSavings(
  price: ModelPrice,
  tokens: TokenCounts,
): number {
  const input = Math.max(0, tokens.input);
  const cacheRead = Math.max(0, tokens.cacheRead);
  const cacheWrite = Math.max(0, tokens.cacheWrite);
  if (cacheRead === 0 && cacheWrite === 0) {
    return 0;
  }
  const cacheWrite1h = Math.min(
    Math.max(tokens.cacheWrite1h ?? 0, 0),
    cacheWrite,
  );
  const f = priceAt(price, input + cacheRead + cacheWrite);
  const oneHour = f.cacheWrite1h > 0 ? f.cacheWrite1h : f.cacheWrite;
  const readSaved = cacheRead * Math.max(0, f.input - f.cacheRead);
  const writePremium =
    (cacheWrite - cacheWrite1h) * Math.max(0, f.cacheWrite - f.input) +
    cacheWrite1h * Math.max(0, oneHour - f.input);
  return (readSaved - writePremium) / 1e6;
}

interface RawCost {
  input?: unknown;
  output?: unknown;
  cache_read?: unknown;
  cache_write?: unknown;
  cache_write_1h?: unknown;
  context_over_200k?: RawCost;
  tiers?: Array<RawCost & { tier?: { type?: unknown; size?: unknown } }>;
}

function parseRawCost(modelId: string, raw: RawCost): ModelPrice | undefined {
  const input = num(raw.input);
  const output = num(raw.output);
  const cacheRead = num(raw.cache_read);
  const cacheWrite = num(raw.cache_write);
  const cacheWrite1h = num(raw.cache_write_1h);
  // A model with all-zero rates is either free or missing pricing; require at least one positive rate.
  if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) {
    return undefined;
  }
  const tiers: PriceTier[] = [];
  if (Array.isArray(raw.tiers)) {
    for (const t of raw.tiers) {
      if (t?.tier?.type === "context" && pos(t.tier.size) > 0) {
        tiers.push({
          above: pos(t.tier.size),
          input: pos(t.input) || input,
          output: pos(t.output) || output,
          cacheRead: pos(t.cache_read) || cacheRead,
          cacheWrite: pos(t.cache_write) || cacheWrite,
          cacheWrite1h: pos(t.cache_write_1h) || cacheWrite1h,
        });
      }
    }
  } else if (
    raw.context_over_200k !== undefined &&
    typeof raw.context_over_200k === "object" &&
    raw.context_over_200k !== null
  ) {
    const t = raw.context_over_200k;
    tiers.push({
      above: 200_000,
      input: pos(t.input) || input,
      output: pos(t.output) || output,
      cacheRead: pos(t.cache_read) || cacheRead,
      cacheWrite: pos(t.cache_write) || cacheWrite,
      cacheWrite1h: pos(t.cache_write_1h) || cacheWrite1h,
    });
  }
  tiers.sort((a, b) => a.above - b.above);
  const base: ModelPrice = {
    input,
    output,
    cacheRead,
    cacheWrite,
    cacheWrite1h,
    ...(tiers.length > 0 ? { tiers } : {}),
  };
  return withOneHourFor(modelId, base);
}

export interface ParsedCatalog {
  /** Keyed by `${provider.toLowerCase()}/${model.toLowerCase()}`. */
  readonly byProviderModel: ReadonlyMap<string, ModelPrice>;
  /** Exact model id fallback (lowercased), populated with canonical providers first. */
  readonly byModel: ReadonlyMap<string, ModelPrice>;
  /** Normalized bare id per provider (`provider/bare`). */
  readonly byProviderBare: ReadonlyMap<string, ModelPrice>;
  /** Normalized bare id across providers (canonical makers first). */
  readonly byBare: ReadonlyMap<string, ModelPrice>;
  /** Dot-as-dash normalized bare id per provider (`provider/dashed`). */
  readonly byProviderDashed: ReadonlyMap<string, ModelPrice>;
  /** Dot-as-dash normalized bare id across providers (canonical makers first). */
  readonly byDashed: ReadonlyMap<string, ModelPrice>;
  /** Date-stripped dashed bare id per provider (null when entries disagree). */
  readonly byProviderSnap: ReadonlyMap<string, ModelPrice | null>;
  /** Date-stripped dashed bare id across providers (canonical makers first). */
  readonly bySnap: ReadonlyMap<string, ModelPrice>;
  /** All provider keys known to the catalog. */
  readonly providers: ReadonlySet<string>;
  readonly count: number;
}

const CANONICAL_PROVIDERS = [
  "anthropic",
  "openai",
  "google",
  "deepseek",
  "mistral",
  "xai",
  "alibaba",
  "zhipuai",
  "zai",
  "opencode",
  "openrouter",
  "amazon-bedrock",
  "google-vertex",
];

function emptyParsedCatalog(): ParsedCatalog {
  return {
    byProviderModel: new Map(),
    byModel: new Map(),
    byProviderBare: new Map(),
    byBare: new Map(),
    byProviderDashed: new Map(),
    byDashed: new Map(),
    byProviderSnap: new Map(),
    bySnap: new Map(),
    providers: new Set(),
    count: 0,
  };
}

/** Parse a `models.dev/api.json` object into exact + normalized lookup indexes. */
export function parseModelsDevApi(raw: unknown): ParsedCatalog {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return emptyParsedCatalog();
  }
  const byProviderModel = new Map<string, ModelPrice>();
  const byModel = new Map<string, ModelPrice>();
  const byProviderBare = new Map<string, ModelPrice>();
  const byBare = new Map<string, ModelPrice>();
  const byProviderDashed = new Map<string, ModelPrice>();
  const byDashed = new Map<string, ModelPrice>();
  const byProviderSnap = new Map<string, ModelPrice | null>();
  const bySnap = new Map<string, ModelPrice>();
  const providers = new Set<string>();

  const entries = Object.entries(raw as Record<string, unknown>);
  // Process canonical providers first so cross-provider fallback prefers first-party makers over resellers.
  entries.sort(([a], [b]) => {
    const ia = CANONICAL_PROVIDERS.indexOf(a.toLowerCase());
    const ib = CANONICAL_PROVIDERS.indexOf(b.toLowerCase());
    if (ia !== -1 && ib !== -1) {
      return ia - ib;
    }
    if (ia !== -1) {
      return -1;
    }
    if (ib !== -1) {
      return 1;
    }
    return a.localeCompare(b);
  });

  const agreeSnap = (key: string, price: ModelPrice): void => {
    if (!byProviderSnap.has(key)) {
      byProviderSnap.set(key, price);
      return;
    }
    const existing = byProviderSnap.get(key);
    if (
      existing !== null &&
      existing !== undefined &&
      !samePrice(existing, price)
    ) {
      byProviderSnap.set(key, null);
    }
  };

  const indexNormalized = (
    pKey: string,
    rawId: string,
    price: ModelPrice,
  ): void => {
    const norm = normalizeModelQuery(pKey, rawId);
    const bare = norm.bare;
    if (bare === "" || ROUTER_IDS.has(bare)) {
      return;
    }
    const dashed = dashedModelId(bare);
    const pBare = `${pKey}/${bare}`;
    const pDashed = `${pKey}/${dashed}`;
    if (!byProviderBare.has(pBare)) {
      byProviderBare.set(pBare, price);
    }
    if (!byBare.has(bare)) {
      byBare.set(bare, price);
    }
    if (!byProviderDashed.has(pDashed)) {
      byProviderDashed.set(pDashed, price);
    }
    if (!byDashed.has(dashed)) {
      byDashed.set(dashed, price);
    }

    const snap = stripDateSuffix(dashed);
    if (snap !== dashed) {
      agreeSnap(`${pKey}/${snap}`, price);
      if (!bySnap.has(snap)) {
        bySnap.set(snap, price);
      }
    }
  };

  for (const [providerId, providerVal] of entries) {
    if (
      providerVal === null ||
      typeof providerVal !== "object" ||
      !("models" in providerVal)
    ) {
      continue;
    }
    const models = (providerVal as { models?: unknown }).models;
    if (
      models === null ||
      typeof models !== "object" ||
      Array.isArray(models)
    ) {
      continue;
    }
    const pKey = providerId.toLowerCase();
    providers.add(pKey);

    const modelEntries = Object.entries(models as Record<string, unknown>).sort(
      ([a], [b]) => a.localeCompare(b),
    );

    for (const [modelKey, modelVal] of modelEntries) {
      if (
        modelVal === null ||
        typeof modelVal !== "object" ||
        !("cost" in modelVal)
      ) {
        continue;
      }
      const rec = modelVal as Record<string, unknown>;
      const id = typeof rec.id === "string" ? rec.id : modelKey;
      const costRaw = rec.cost;
      if (costRaw === null || typeof costRaw !== "object") {
        continue;
      }
      const price = parseRawCost(id, costRaw as RawCost);
      if (price === undefined) {
        continue;
      }
      const mKey = id.toLowerCase();
      byProviderModel.set(`${pKey}/${mKey}`, price);
      if (!byModel.has(mKey)) {
        byModel.set(mKey, price);
      }
      indexNormalized(pKey, id, price);
      if (modelKey.toLowerCase() !== mKey) {
        indexNormalized(pKey, modelKey, price);
      }

      // If models.dev provides `canonical_model_id` for a maker's own entry, index it too.
      if (typeof rec.canonical_model_id === "string") {
        const canonical = rec.canonical_model_id.trim().toLowerCase();
        const slash = canonical.indexOf("/");
        if (slash > 0) {
          const maker = canonical.slice(0, slash);
          if (maker === pKey || pKey.startsWith(`${maker}-`)) {
            indexNormalized(pKey, canonical, price);
          }
        }
      }
    }
  }
  return {
    byProviderModel,
    byModel,
    byProviderBare,
    byBare,
    byProviderDashed,
    byDashed,
    byProviderSnap,
    bySnap,
    providers,
    count: byProviderModel.size,
  };
}

let cachedBundled: ParsedCatalog | undefined;

/** Load the bundled models.dev snapshot shipped with the host. */
export function loadBundledCatalog(): ParsedCatalog {
  if (cachedBundled !== undefined) {
    return cachedBundled;
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const gzPath = join(here, "bundled-prices.json.gz");
  if (!existsSync(gzPath)) {
    cachedBundled = emptyParsedCatalog();
    return cachedBundled;
  }
  const raw = JSON.parse(gunzipSync(readFileSync(gzPath)).toString("utf8"));
  cachedBundled = parseModelsDevApi(raw);
  return cachedBundled;
}

export interface RefreshResult {
  readonly ok: boolean;
  readonly models: number;
  readonly updatedAt: number | null;
  readonly error?: string | undefined;
}

interface CustomIndex {
  /** Reverse lookup by the winning rate object, even when two overrides have identical rates. */
  readonly source: Map<ModelPrice, number>;
  readonly exact: Map<string, ModelPrice>;
  readonly byModel: Map<string, ModelPrice>;
  readonly byProviderDashed: Map<string, ModelPrice>;
  readonly byDashed: Map<string, ModelPrice>;
}

function buildCustomIndex(list: readonly CustomModelPrice[]): CustomIndex {
  const source = new Map<ModelPrice, number>();
  const exact = new Map<string, ModelPrice>();
  const byModel = new Map<string, ModelPrice>();
  const byProviderDashed = new Map<string, ModelPrice>();
  const byDashed = new Map<string, ModelPrice>();

  for (const [index, item] of list.entries()) {
    const rawProvider = item.provider.trim().toLowerCase();
    const rawModel = item.model.trim().toLowerCase();
    if (rawModel === "") {
      continue;
    }
    const price = withOneHourFor(rawModel, {
      input: num(item.input),
      output: num(item.output),
      cacheRead: num(item.cacheRead),
      cacheWrite: num(item.cacheWrite),
      cacheWrite1h: num(item.cacheWrite1h),
    });
    source.set(price, index);
    const norm = normalizeModelQuery(rawProvider, rawModel);
    const dashed = dashedModelId(norm.bare);
    if (rawProvider !== "") {
      const canon = canonicalProvider(rawProvider);
      exact.set(`${rawProvider}/${rawModel}`, price);
      exact.set(`${canon}/${rawModel}`, price);
      if (dashed !== "") {
        byProviderDashed.set(`${rawProvider}/${dashed}`, price);
        byProviderDashed.set(`${canon}/${dashed}`, price);
      }
    } else {
      byModel.set(rawModel, price);
      if (dashed !== "") {
        byDashed.set(dashed, price);
      }
    }
  }
  return { source, exact, byModel, byProviderDashed, byDashed };
}

/**
 * Host-side pricing catalog: starts from the bundled snapshot (plus any cached refresh in
 * `cachePath` and user-defined custom overrides), never touches the network unless `refresh()`
 * is explicitly called.
 */
export class PriceCatalog {
  #catalog: ParsedCatalog;
  #bundledFallback?: PriceCatalog;
  #updatedAt: number | null = null;
  #customList: CustomModelPrice[] = [];
  #customIndex: CustomIndex = buildCustomIndex([]);
  #lookupCache = new Map<string, ModelPrice | undefined>();
  #version = 1;
  readonly #cachePath: string | undefined;

  constructor(options?: {
    cachePath?: string | undefined;
    catalog?: ParsedCatalog | undefined;
    customPrices?: readonly CustomModelPrice[] | undefined;
  }) {
    this.#cachePath = options?.cachePath;
    this.#catalog = options?.catalog ?? loadBundledCatalog();
    if (
      options?.catalog === undefined &&
      this.#cachePath !== undefined &&
      existsSync(this.#cachePath)
    ) {
      try {
        const saved = JSON.parse(readFileSync(this.#cachePath, "utf8")) as {
          updatedAt?: unknown;
          data?: unknown;
        };
        const parsed = parseModelsDevApi(saved.data ?? saved);
        if (parsed.count > 0) {
          // An older manual refresh may predate models shipped in this build.
          this.#bundledFallback = new PriceCatalog({ catalog: this.#catalog });
          this.#catalog = parsed;
          this.#updatedAt =
            typeof saved.updatedAt === "number" ? saved.updatedAt : null;
        }
      } catch {
        // Corrupt cache: keep bundled snapshot.
      }
    }
    if (options?.customPrices !== undefined) {
      this.setCustomPrices(options.customPrices);
    }
  }

  get modelCount(): number {
    return this.#catalog.count;
  }

  get updatedAt(): number | null {
    return this.#updatedAt;
  }

  get customCount(): number {
    return this.#customList.length;
  }

  get version(): number {
    return this.#version;
  }

  customPrices(): CustomModelPrice[] {
    return this.#customList.map((entry) => ({ ...entry }));
  }

  /** Row of the winning override in customPrices(), if this was a custom rate. */
  customPriceIndex(provider: string, model: string): number | undefined {
    const price = this.lookup(provider, model);
    return price === undefined
      ? undefined
      : this.#customIndex.source.get(price);
  }

  /** Replace the active custom price overrides (typically loaded from SQLite). */
  setCustomPrices(overrides: readonly CustomModelPrice[]): void {
    this.#customList = overrides.map((entry) => ({ ...entry }));
    this.#customIndex = buildCustomIndex(this.#customList);
    this.#lookupCache.clear();
    this.#version += 1;
  }

  /**
   * Look up a model's price by `(provider, model)`:
   * 1. User custom price override (exact then normalized)
   * 2. Exact catalog match (`provider/model`, then `model`)
   * 3. Bounded normalized match (routing prefix, Bedrock framing, `:tag`/`(variant)`/`[1m]`,
   *    `-latest`, dot↔dash, calendar snapshot date) — never unbounded prefix guessing.
   */
  lookup(provider: string, model: string): ModelPrice | undefined {
    const cacheKey = `${provider}\u0000${model}`;
    if (this.#lookupCache.has(cacheKey)) {
      return this.#lookupCache.get(cacheKey);
    }
    const found =
      this.#lookupUncached(provider, model) ??
      this.#bundledFallback?.lookup(provider, model);
    this.#lookupCache.set(cacheKey, found);
    return found;
  }

  #lookupUncached(provider: string, model: string): ModelPrice | undefined {
    const trimmed = model.trim();
    if (trimmed === "") {
      return undefined;
    }
    const lowered = trimmed.toLowerCase();
    if (ROUTER_IDS.has(lowered)) {
      return undefined;
    }

    const norm = normalizeModelQuery(
      provider,
      trimmed,
      this.#catalog.providers,
    );
    if (norm.bare === "" || ROUTER_IDS.has(norm.bare)) {
      return undefined;
    }

    const candidates = normalizedCandidates(norm.bare);

    // 1. User custom overrides always win over catalog defaults.
    if (this.#customList.length > 0) {
      for (const p of norm.providers) {
        const directCustom = this.#customIndex.exact.get(
          `${p}/${norm.rawModel}`,
        );
        if (directCustom !== undefined) {
          return directCustom;
        }
      }
      const modelCustom = this.#customIndex.byModel.get(norm.rawModel);
      if (modelCustom !== undefined) {
        return modelCustom;
      }
      for (const cand of candidates) {
        const dashed = dashedModelId(cand);
        for (const p of norm.providers) {
          const hit = this.#customIndex.byProviderDashed.get(`${p}/${dashed}`);
          if (hit !== undefined) {
            return hit;
          }
        }
      }
      for (const cand of candidates) {
        const hit = this.#customIndex.byDashed.get(dashedModelId(cand));
        if (hit !== undefined) {
          return hit;
        }
      }
    }

    // 2. Exact catalog match on raw model ID.
    for (const p of norm.providers) {
      const direct = this.#catalog.byProviderModel.get(`${p}/${norm.rawModel}`);
      if (direct !== undefined) {
        return direct;
      }
    }
    const exactModel = this.#catalog.byModel.get(norm.rawModel);
    if (exactModel !== undefined) {
      return exactModel;
    }

    // 3. Bounded normalized index cascade (provider-specific first, then cross-provider).
    for (const cand of candidates) {
      for (const p of norm.providers) {
        const hit =
          this.#catalog.byProviderBare.get(`${p}/${cand}`) ??
          this.#catalog.byProviderDashed.get(`${p}/${cand}`);
        if (hit !== undefined) {
          return hit;
        }
        const snap = this.#catalog.byProviderSnap.get(`${p}/${cand}`);
        if (snap !== undefined && snap !== null) {
          return snap;
        }
      }
    }

    for (const cand of candidates) {
      const hit =
        this.#catalog.byBare.get(cand) ??
        this.#catalog.byDashed.get(cand) ??
        this.#catalog.bySnap.get(cand);
      if (hit !== undefined) {
        return hit;
      }
    }

    return undefined;
  }

  /** Price one usage row. Provider-reported cost wins when positive and finite. */
  price(
    provider: string,
    model: string,
    tokens: TokenCounts,
    reportedCost?: number | undefined,
    requestBoundary = true,
  ): PricedResult {
    const found = this.lookup(provider, model);
    // A legacy message or cumulative gap cannot prove a long-context call.
    const modelPrice =
      found && !requestBoundary ? { ...found, tiers: undefined } : found;
    const cacheSavings =
      modelPrice === undefined ? 0 : computeCacheSavings(modelPrice, tokens);

    if (
      reportedCost !== undefined &&
      Number.isFinite(reportedCost) &&
      reportedCost > 0
    ) {
      return { cost: reportedCost, priceKnown: true, cacheSavings };
    }
    if (modelPrice === undefined) {
      return { cost: 0, priceKnown: false, cacheSavings: 0 };
    }
    return {
      cost: computeCost(modelPrice, tokens),
      priceKnown: true,
      cacheSavings,
    };
  }

  /** Refresh the catalog from models.dev. On failure, keeps the existing catalog intact. */
  async refresh(
    fetchImpl: typeof fetch = fetch,
    now: () => number = Date.now,
  ): Promise<RefreshResult> {
    try {
      const response = await fetchImpl(MODELS_DEV_URL, {
        headers: { Accept: "application/json" },
      });
      if (!response.ok) {
        return {
          ok: false,
          models: this.#catalog.count,
          updatedAt: this.#updatedAt,
          error: `HTTP ${response.status}`,
        };
      }
      const data: unknown = await response.json();
      const parsed = parseModelsDevApi(data);
      if (parsed.count === 0) {
        return {
          ok: false,
          models: this.#catalog.count,
          updatedAt: this.#updatedAt,
          error: "Catalog contained no priced models",
        };
      }
      const at = now();
      this.#catalog = parsed;
      this.#updatedAt = at;
      this.#lookupCache.clear();
      this.#version += 1;
      if (this.#cachePath !== undefined) {
        try {
          writeFileSync(
            this.#cachePath,
            JSON.stringify({ updatedAt: at, data }),
            "utf8",
          );
        } catch {
          // Non-fatal: in-memory catalog is still updated.
        }
      }
      return { ok: true, models: parsed.count, updatedAt: at };
    } catch (error) {
      return {
        ok: false,
        models: this.#catalog.count,
        updatedAt: this.#updatedAt,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
