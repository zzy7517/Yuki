/*
 * Servers to add: a few the host names itself, and what the official MCP Registry
 * (registry.modelcontextprotocol.io) finds for a search.
 *
 * A Registry entry says how a server is started: a package (npm, PyPI, an image) with its
 * arguments, or an address with its headers. That is turned into the command, arguments, address
 * and the names of what has to be filled in, and the page's form is filled with it: nothing is
 * started and nothing is written until the user saves.
 *
 * A search of the Registry ranks what it finds itself (names and titles before descriptions) and
 * puts first what its own publisher registered. Answers are kept ten minutes, and one search
 * under way is one request.
 */
import { setGlobalProxyFromEnv } from "node:http";
import type {
  McpMarketInput,
  McpMarketView,
  McpTransport,
} from "@eta/client-contracts";
import type { FetchLike } from "./oauth";
import { sanitize } from "./names";

/** The MCP Registry's search. A variable, for a test to answer it. */
const REGISTRY = "https://registry.modelcontextprotocol.io/v0/servers";

/** How long an answer is kept. */
const KEPT_MS = 10 * 60_000;

/** How many of the Registry's a search lists. */
const SHOWN = 30;

/** How long the Registry has to answer. */
const WAIT_MS = 8_000;

/** One of the few servers the host names before anything is searched. */
interface Featured {
  id: string;
  name: string;
  title: string;
  publisher: string;
  description: string;
  repository: string;
  transport: McpTransport;
  command?: string;
  args?: string[];
  url?: string;
  env?: McpMarketInput[];
  headers?: McpMarketInput[];
}

const KEY = (
  name: string,
  description: string | null = null,
): McpMarketInput => ({
  name,
  required: true,
  description,
  value: null,
});

/**
 * A few servers most people want, each as its publisher starts it. Kept to what is public in
 * each one's own documentation and in the Registry.
 */
const FEATURED: readonly Featured[] = [
  {
    id: "context7",
    name: "context7",
    title: "Context7",
    publisher: "Upstash",
    description:
      "Up-to-date documentation and code examples for libraries and frameworks",
    repository: "https://github.com/upstash/context7",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@upstash/context7-mcp"],
    env: [
      {
        name: "CONTEXT7_API_KEY",
        required: false,
        description: null,
        value: null,
      },
    ],
  },
  {
    id: "playwright",
    name: "playwright",
    title: "Playwright",
    publisher: "Microsoft",
    description:
      "Drive a browser: click, type, take screenshots, test web pages",
    repository: "https://github.com/microsoft/playwright-mcp",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@playwright/mcp"],
  },
  {
    id: "chrome-devtools",
    name: "chrome-devtools",
    title: "Chrome DevTools",
    publisher: "Google",
    description:
      "Inspect, debug and profile a live Chrome page from its DevTools",
    repository: "https://github.com/ChromeDevTools/chrome-devtools-mcp",
    transport: "stdio",
    command: "npx",
    args: ["-y", "chrome-devtools-mcp"],
  },
  {
    id: "github",
    name: "github",
    title: "GitHub",
    publisher: "GitHub",
    description: "Repositories, issues, pull requests and workflows on GitHub",
    repository: "https://github.com/github/github-mcp-server",
    transport: "http",
    url: "https://api.githubcopilot.com/mcp/",
    headers: [
      KEY("Authorization", "A GitHub token: Bearer followed by the token"),
    ],
  },
  {
    id: "filesystem",
    name: "filesystem",
    title: "Filesystem",
    publisher: "Model Context Protocol",
    description:
      "Read, write, search and edit files in the folders it is given",
    repository: "https://github.com/modelcontextprotocol/servers",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-filesystem"],
  },
  {
    id: "memory",
    name: "memory",
    title: "Memory",
    publisher: "Model Context Protocol",
    description: "A knowledge graph an assistant keeps between conversations",
    repository: "https://github.com/modelcontextprotocol/servers",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-memory"],
  },
  {
    id: "sequential-thinking",
    name: "sequential-thinking",
    title: "Sequential Thinking",
    publisher: "Model Context Protocol",
    description: "Step-by-step thinking that can be revised and branched",
    repository: "https://github.com/modelcontextprotocol/servers",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-sequential-thinking"],
  },
  {
    id: "time",
    name: "time",
    title: "Time",
    publisher: "Model Context Protocol",
    description: "The current time and conversion between time zones",
    repository: "https://github.com/modelcontextprotocol/servers",
    transport: "stdio",
    command: "uvx",
    args: ["mcp-server-time"],
  },
  {
    id: "fetch",
    name: "fetch",
    title: "Fetch",
    publisher: "Model Context Protocol",
    description: "Fetch a web page and turn it to markdown for the model",
    repository: "https://github.com/modelcontextprotocol/servers",
    transport: "stdio",
    command: "uvx",
    args: ["mcp-server-fetch"],
  },
  {
    id: "git",
    name: "git",
    title: "Git",
    publisher: "Model Context Protocol",
    description: "Repositories, branches, commits and diffs through git",
    repository: "https://github.com/modelcontextprotocol/servers",
    transport: "stdio",
    command: "uvx",
    args: ["mcp-server-git"],
  },
  {
    id: "exa",
    name: "exa",
    title: "Exa",
    publisher: "Exa",
    description: "Web search, fetching pages and research in several steps",
    repository: "https://github.com/exa-labs/exa-mcp-server",
    transport: "http",
    url: "https://mcp.exa.ai/mcp",
  },
  {
    id: "sentry",
    name: "sentry",
    title: "Sentry",
    publisher: "Sentry",
    description: "Errors and performance of a project on Sentry",
    repository: "https://github.com/getsentry/sentry-mcp",
    transport: "http",
    url: "https://mcp.sentry.dev/mcp",
  },
  {
    id: "linear",
    name: "linear",
    title: "Linear",
    publisher: "Linear",
    description: "Issues, projects and documents in a Linear workspace",
    repository: "https://linear.app/docs/mcp",
    transport: "http",
    url: "https://mcp.linear.app/mcp",
  },
  {
    id: "notion",
    name: "notion",
    title: "Notion",
    publisher: "Notion",
    description: "Search, read and edit pages and databases in Notion",
    repository: "https://github.com/makenotion/notion-mcp-server",
    transport: "http",
    url: "https://mcp.notion.com/mcp",
  },
  {
    id: "figma",
    name: "figma",
    title: "Figma",
    publisher: "Figma",
    description: "Design files, frames and components from Figma",
    repository: "https://developers.figma.com/docs/figma-mcp-server/",
    transport: "http",
    url: "https://mcp.figma.com/mcp",
  },
  {
    id: "deepwiki",
    name: "deepwiki",
    title: "DeepWiki",
    publisher: "Cognition",
    description: "Documentation of a GitHub repository, made by DeepWiki",
    repository: "https://deepwiki.com/mcp",
    transport: "http",
    url: "https://mcp.deepwiki.com/mcp",
  },
];

/** One answer: what is shown, and why the Registry's part of it may be missing. */
export interface MarketAnswer {
  servers: McpMarketView[];
  error: string | null;
}

/** How a server is reached, and what it is called in the catalog: enough to tell whether two are the same. */
export interface Launch {
  name: string;
  transport: string;
  command: string | null;
  args: string[];
  url: string | null;
}

/**
 * Whether two entries start the same server: the same address, or the same command with the
 * same words, a package with or without its version counted alike.
 */
export function sameLaunch(left: Launch, right: Launch): boolean {
  if (left.transport !== right.transport || left.command !== right.command) {
    return false;
  }
  if (left.url !== null || right.url !== null) {
    return (
      left.url !== null &&
      right.url !== null &&
      trimUrl(left.url) === trimUrl(right.url)
    );
  }
  const bare = (args: string[]): string[] =>
    args.map((arg) => (arg.startsWith("-") ? arg : stripVersion(arg)));
  return JSON.stringify(bare(left.args)) === JSON.stringify(bare(right.args));
}

/** A scoped package (`@scope/name@1.2.3`) and a plain one (`name@1.2.3`) without the version. */
const stripVersion = (word: string): string => {
  const version = /@\d[^/]*$/.exec(word);
  return version === null || version.index === 0
    ? word
    : word.slice(0, version.index);
};

const trimUrl = (url: string): string =>
  url.replace(/\/+$/, "").replace(/#.*$/, "");

/* ---------------------------------------------------------------- the Registry's shapes, as far as they are read */

interface Argument {
  type?: string;
  name?: string;
  value?: string;
}

interface Package {
  registryType?: string;
  identifier?: string;
  version?: string;
  transport?: { type?: string };
  runtimeArguments?: Argument[];
  packageArguments?: Argument[];
  environmentVariables?: {
    name?: string;
    description?: string;
    value?: string;
    isRequired?: boolean;
    isSecret?: boolean;
  }[];
}

interface Remote {
  type?: string;
  url?: string;
  headers?: {
    name?: string;
    description?: string;
    value?: string;
    required?: boolean;
    isSecret?: boolean;
  }[];
}

interface RegistryServer {
  name?: string;
  title?: string;
  description?: string;
  repository?: { url?: string };
  version?: string;
  packages?: Package[];
  remotes?: Remote[];
}

const table = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** A value to fill in, as the Registry says of it: a literal one is given, one with a name in braces is the user's. */
function inputOf(given: {
  name?: string;
  description?: string;
  value?: string;
  isRequired?: boolean;
  required?: boolean;
  isSecret?: boolean;
}): McpMarketInput | undefined {
  const name =
    typeof given.name === "string" && given.name !== ""
      ? given.name
      : undefined;
  if (name === undefined) {
    return undefined;
  }
  const value = typeof given.value === "string" ? given.value : undefined;
  const literal =
    value !== undefined && !value.includes("{") && given.isSecret !== true;
  return {
    name,
    required: !literal || given.isRequired === true || given.required === true,
    description:
      typeof given.description === "string" && given.description !== ""
        ? given.description
        : value !== undefined && value.includes("{")
          ? `As the Registry writes it: ${value}`
          : null,
    value: literal ? value : null,
  };
}

/** The words of the Registry's arguments, named ones as `--name value`. */
function wordsOf(args: Argument[] | undefined): string[] | undefined {
  if (args === undefined) {
    return [];
  }
  const out: string[] = [];
  for (const arg of args) {
    if (arg.type === "named") {
      if (arg.name === undefined) {
        return undefined;
      }
      out.push(arg.name);
      if (arg.value !== undefined) {
        out.push(arg.value);
      }
    } else if (arg.type === "positional") {
      // One the user has to give (a folder) has no value: the form's arguments are theirs to finish.
      if (arg.value !== undefined) {
        out.push(arg.value);
      }
    }
  }
  return out.every((word) => !word.includes("{")) ? out : undefined;
}

/** How a Registry package is started; undefined for one this host cannot start as it says. */
function launchOf(
  pkg: Package,
): { command: string; args: string[] } | undefined {
  const identifier =
    typeof pkg.identifier === "string" ? pkg.identifier : undefined;
  if (identifier === undefined || identifier === "") {
    return undefined;
  }
  if (pkg.transport !== undefined && pkg.transport.type !== "stdio") {
    return undefined;
  }
  const version =
    typeof pkg.version === "string" && pkg.version !== ""
      ? pkg.version
      : undefined;
  const runtime = wordsOf(pkg.runtimeArguments);
  const own = wordsOf(pkg.packageArguments);
  if (runtime === undefined || own === undefined) {
    return undefined;
  }
  const pinned =
    version === undefined ? identifier : `${identifier}@${version}`;
  switch (pkg.registryType) {
    case "npm":
    case "mcpb":
      return { command: "npx", args: ["-y", pinned, ...runtime, ...own] };
    case "pypi":
      return { command: "uvx", args: [...runtime, pinned, ...own] };
    case "oci":
      return {
        command: "docker",
        args: [
          "run",
          "-i",
          "--rm",
          version === undefined ? identifier : `${identifier}:${version}`,
          ...runtime,
          ...own,
        ],
      };
    default:
      return undefined;
  }
}

/** A name for the catalog, from how the Registry names a server: its last part, as a name may be written. */
function shortName(server: RegistryServer): string {
  const last = (server.name ?? "").split("/").pop() ?? "";
  const fromTitle = sanitize((server.title ?? "").split(/[\s:]+/)[0] ?? "");
  return sanitize(last) || fromTitle || "server";
}

const publisherOf = (server: RegistryServer): string | null => {
  const repository = server.repository?.url;
  const owner = /github\.com\/([^/]+)/.exec(repository ?? "")?.[1];
  if (owner !== undefined) {
    return owner;
  }
  const name = (server.name ?? "").split("/");
  return name.length > 1 ? (name[0] ?? null) : null;
};

/** One Registry entry as the page shows it; undefined when there is no way here to reach it. */
function viewOf(server: RegistryServer): McpMarketView | undefined {
  const name = shortName(server);
  const common = {
    id: server.name ?? name,
    name,
    title: server.title ?? null,
    description: server.description ?? "",
    publisher: publisherOf(server),
    repository: server.repository?.url ?? null,
    have: null,
    featured: false,
  };
  for (const pkg of server.packages ?? []) {
    const launch = launchOf(pkg);
    if (launch === undefined) {
      continue;
    }
    return {
      ...common,
      transport: "stdio",
      command: launch.command,
      args: launch.args,
      url: null,
      env: (pkg.environmentVariables ?? [])
        .map(inputOf)
        .filter((input): input is McpMarketInput => input !== undefined),
      headers: [],
    };
  }
  for (const remote of server.remotes ?? []) {
    if (remote.type !== "streamable-http" && remote.type !== "sse") {
      continue;
    }
    const url = typeof remote.url === "string" ? remote.url : undefined;
    if (url === undefined || url.includes("{")) {
      continue;
    }
    return {
      ...common,
      transport: remote.type === "sse" ? "sse" : "http",
      command: null,
      args: [],
      url,
      env: [],
      headers: (remote.headers ?? [])
        .map(inputOf)
        .filter((input): input is McpMarketInput => input !== undefined),
    };
  }
  return undefined;
}

const featuredView = (one: Featured): McpMarketView => ({
  id: one.id,
  name: one.name,
  title: one.title,
  description: one.description,
  publisher: one.publisher,
  transport: one.transport,
  command: one.command ?? null,
  args: one.args ?? [],
  url: one.url ?? null,
  env: one.env ?? [],
  headers: one.headers ?? [],
  repository: one.repository,
  have: null,
  featured: true,
});

/* ---------------------------------------------------------------- ranking */

const words = (text: string): string[] =>
  text
    .toLowerCase()
    .split(/[^\p{L}\p{N}_]+/u)
    .filter((word) => word !== "");

/** How well a server answers a search: its name and title count for far more than its description. */
function scoreOf(server: McpMarketView, query: string): number {
  const whole = query.toLowerCase();
  const name = `${server.id} ${server.name}`.toLowerCase();
  const title = (server.title ?? "").toLowerCase();
  const description = server.description.toLowerCase();
  let score = 0;
  if (name === whole || title === whole) {
    score += 100;
  } else if (name.split(/[\s/]+/).some((part) => part === whole)) {
    score += 80;
  } else if (name.includes(whole) || title.includes(whole)) {
    score += 60;
  }
  const parts = words(query);
  if (parts.length === 0) {
    return score;
  }
  let named = 0;
  let described = 0;
  for (const part of parts) {
    if (name.includes(part) || title.includes(part)) {
      named += 1;
    } else if (description.includes(part)) {
      described += 1;
    }
  }
  if (named + described === 0) {
    return -1;
  }
  score += named * 20 + described * 4;
  // What its own publisher registered: the repository is the one its Registry name comes from.
  const owner = /github\.com\/([^/]+)/
    .exec(server.repository ?? "")?.[1]
    ?.toLowerCase();
  if (owner !== undefined && server.id.toLowerCase().includes(owner)) {
    score += 15;
  }
  return score;
}

/** Whether a search is an address or a package: found by what it starts, not by a word of its name. */
export class Market {
  readonly #kept = new Map<string, { at: number; got: MarketAnswer }>();
  readonly #underway = new Map<string, Promise<MarketAnswer>>();
  #proxied = false;

  constructor(
    private readonly deps: {
      fetch: FetchLike;
      now: () => number;
      warn: (message: string) => void;
      /** The Registry's search; the real one unless a test answers it. */
      registry?: string | undefined;
    },
  ) {}

  /**
   * What Discover shows: with nothing searched, the host's own few; with a search, those of them
   * that match and what the Registry finds, best first.
   */
  search(query: string, catalog: readonly Launch[]): Promise<MarketAnswer> {
    const q = query.trim().toLowerCase();
    const kept = this.#kept.get(q);
    if (kept !== undefined && this.deps.now() - kept.at < KEPT_MS) {
      return Promise.resolve(this.#fresh(kept.got, catalog));
    }
    const underway = this.#underway.get(q);
    if (underway !== undefined) {
      return underway.then((got) => this.#fresh(got, catalog));
    }
    // Which of them the catalog has is read as each answer goes out, the first included.
    const asked = this.#ask(q, catalog).finally(() => this.#underway.delete(q));
    this.#underway.set(q, asked);
    return asked.then((got) => this.#fresh(got, catalog));
  }

  /** The catalog may have changed since an answer: which of them it has is read again. */
  #fresh(got: MarketAnswer, catalog: readonly Launch[]): MarketAnswer {
    return {
      ...got,
      servers: got.servers.map((server) => ({
        ...server,
        have: this.#have(server, catalog),
      })),
    };
  }

  #have(server: McpMarketView, catalog: readonly Launch[]): string | null {
    const launch: Launch = {
      name: server.name,
      transport: server.transport,
      command: server.command,
      args: server.args,
      url: server.url,
    };
    for (const row of catalog) {
      if (sameLaunch(row, launch)) return row.name;
    }
    return null;
  }

  async #ask(q: string, _catalog: readonly Launch[]): Promise<MarketAnswer> {
    const own = FEATURED.map(featuredView).filter(
      (server) => scoreOf(server, q) >= 0 || q === "",
    );
    let servers: McpMarketView[] = own.map((server) => ({
      ...server,
      have: null,
    }));
    let error: string | null = null;
    if (q.length >= 2) {
      try {
        const found = await this.#registry(q);
        const ranked = found
          .map((server) => ({ server, score: scoreOf(server, q) }))
          .filter((one) => one.score >= 0)
          .sort(
            (left, right) =>
              right.score - left.score ||
              left.server.name.localeCompare(right.server.name),
          )
          .slice(0, SHOWN)
          .map((one) => one.server);
        servers = [
          ...servers,
          ...ranked.filter(
            (server) => !servers.some((mine) => sameLaunch(mine, server)),
          ),
        ];
      } catch (problem) {
        error = `the MCP Registry did not answer: ${problem instanceof Error ? problem.message : String(problem)}`;
        this.deps.warn(`[mcp] ${error}`);
      }
    }
    const got: MarketAnswer = { servers, error };
    this.#kept.set(q, { at: this.deps.now(), got });
    return got;
  }

  async #registry(q: string): Promise<McpMarketView[]> {
    const url = `${this.deps.registry ?? REGISTRY}?search=${encodeURIComponent(q)}&version=latest&limit=100`;
    this.#proxy();
    let res: Response;
    try {
      res = await this.deps.fetch(url, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(WAIT_MS),
      });
    } catch (problem) {
      throw new Error(
        problem instanceof Error ? problem.message : String(problem),
      );
    }
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const body = table(await res.json());
    const seen = new Set<string>();
    const out: McpMarketView[] = [];
    for (const item of Array.isArray(body.servers) ? body.servers : []) {
      const server = table(table(item).server);
      const view = viewOf(server as RegistryServer);
      if (view === undefined || seen.has(view.id)) {
        continue;
      }
      seen.add(view.id);
      out.push(view);
    }
    return out;
  }

  /**
   * The Registry is on the public internet, where a machine may reach it through a proxy its
   * environment names. Node's fetch reads those variables only when told to, once: told here,
   * the first time the Registry is asked.
   */
  #proxy(): void {
    if (this.#proxied) {
      return;
    }
    this.#proxied = true;
    const named = [
      "HTTPS_PROXY",
      "https_proxy",
      "HTTP_PROXY",
      "http_proxy",
    ].some(
      (name) => process.env[name] !== undefined && process.env[name] !== "",
    );
    if (!named) {
      return;
    }
    try {
      setGlobalProxyFromEnv();
    } catch (error) {
      this.deps.warn(
        `[mcp] the proxy the environment names could not be used: ${String(error)}`,
      );
    }
  }
}
