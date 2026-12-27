/*
 * Skills to add, as skills.sh lists them: the most installed, before anything is searched, and
 * what a search finds. skills.sh says of each only where it is (`owner/repo`, and the skill's
 * folder in it) and how many installed it. To add one, its repository is fetched as any is
 * (`install` in `more.ts`), so nothing here writes anything.
 *
 * The most installed are not an API of their own: skills.sh writes them into its front page,
 * and they are read out of that. Answers are kept ten minutes, and one search under way is one
 * request. The network is reached through the proxy the environment names, where it names one.
 */
import type {
  SkillLibraryResults,
  SkillMarketView,
} from "@yuki/client-contracts";
import { MARKET_WAIT_MS, MarketCache } from "../market-cache";
import type { SkillRow } from "./catalog";
import { repositoryName } from "./git-source";
import { said } from "./place";

/** Where skills.sh is. */
const BASE = "https://www.skills.sh";

/** How many a search lists. */
const SEARCHED = 30;

/** How many of the most installed are named before anything is searched. */
const POPULAR = 12;

/** One skill as skills.sh says of it. */
interface Listed {
  source: string;
  skillId: string;
  name: string;
  installs: number | null;
}

/** One answer: what was listed, and why none of it when that is so. */
interface Answer {
  items: Listed[];
  error: string | null;
}

const table = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** What a list of skills.sh's is kept of: where each is, and how many installed it. */
function listed(value: unknown): Listed[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const out: Listed[] = [];
  for (const one of value) {
    const item = table(one);
    if (typeof item.source !== "string" || typeof item.skillId !== "string") {
      continue;
    }
    out.push({
      source: item.source,
      skillId: item.skillId,
      name: typeof item.name === "string" ? item.name : item.skillId,
      installs: typeof item.installs === "number" ? item.installs : null,
    });
  }
  return out;
}

/**
 * The list skills.sh writes into its front page, as a script would read it: a JSON array inside
 * a string of the page's own script, with its quotes written as `\"`. Undefined when the page
 * does not have it.
 */
function embedded(html: string): unknown {
  const at = html.indexOf(String.raw`initialSkills\":[`);
  const start = html.indexOf("[", at);
  if (at === -1 || start === -1) {
    return undefined;
  }
  let depth = 0;
  let inString = false;
  for (let i = start; i < html.length; i += 1) {
    const char = html[i];
    if (char === "\\") {
      // An escape takes the character after it; a quote there opens or closes a string.
      if (html[i + 1] === '"') {
        inString = !inString;
      }
      i += 1;
      continue;
    }
    if (inString) {
      continue;
    }
    if (char === "[") {
      depth += 1;
    } else if (char === "]" && (depth -= 1) === 0) {
      try {
        return JSON.parse(JSON.parse(`"${html.slice(start, i + 1)}"`));
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

type KnownSkillRef = Pick<
  SkillRow,
  "name" | "sourceKind" | "source" | "subPath"
>;

/** One of skills.sh's as Discover shows it: whether the library already has it, by where it is or by its name. */
function viewOf(
  item: Listed,
  rows: readonly KnownSkillRef[],
  featured: boolean,
): SkillMarketView {
  const mine = rows.find(
    (row) =>
      row.name === item.skillId ||
      (row.sourceKind === "git" &&
        repositoryName(row.source).toLowerCase() ===
          item.source.toLowerCase() &&
        (row.subPath === item.skillId || row.subPath === null)),
  );
  return {
    id: `${item.source}/${item.skillId}`,
    name: item.skillId,
    by: item.source,
    installs: item.installs,
    have: mine?.name ?? null,
    featured,
  };
}

export class SkillMarket {
  readonly #cache: MarketCache<Answer>;

  constructor(
    private readonly deps: {
      fetch: typeof fetch;
      now: () => number;
      warn: (message: string) => void;
      base?: string | undefined;
    },
  ) {
    this.#cache = new MarketCache({
      tag: "skills",
      now: deps.now,
      warn: deps.warn,
    });
  }

  /** The most installed when nothing is searched, else what the search lists. Never throws: `error` says why the list is missing. */
  async search(
    query: string,
    rows: readonly KnownSkillRef[],
  ): Promise<SkillLibraryResults["market"]> {
    const words = query.trim().toLowerCase();
    const answer = await this.#cache.get(words, () => this.#ask(words));
    return {
      skills: answer.items.map((item) => viewOf(item, rows, words === "")),
      error: answer.error,
    };
  }

  async #ask(words: string): Promise<Answer> {
    try {
      this.#cache.ensureProxy();
      const base = (this.deps.base ?? BASE).replace(/\/+$/u, "");
      const search =
        words === ""
          ? `${base}/`
          : `${base}/api/search?q=${encodeURIComponent(words)}&limit=${SEARCHED}`;
      const response = await this.deps.fetch(search, {
        signal: AbortSignal.timeout(MARKET_WAIT_MS),
      });
      if (!response.ok) {
        throw new Error(`skills.sh answered ${response.status}`);
      }
      if (words !== "") {
        return {
          items: listed(table(await response.json()).skills),
          error: null,
        };
      }
      const items = listed(embedded(await response.text()));
      return {
        items: items.slice(0, POPULAR),
        error:
          items.length === 0
            ? "skills.sh did not say which skills are the most installed"
            : null,
      };
    } catch (error) {
      this.deps.warn(`[skills] skills.sh could not be asked: ${said(error)}`);
      return { items: [], error: said(error) };
    }
  }
}
