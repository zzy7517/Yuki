import type { AgentRecord, ProjectRecord } from "../targets";
import { runGit } from "@yuki/host-core/git";
import type { Wire } from "@yuki/host-core/pipe/wire-service";
import { type RunGit } from "./git-source";
import { type Env, type Symlink } from "./place";
import type { Store } from "@yuki/host-core/store";

export interface SkillsDeps {
  store: Store;
  wire: Wire;
  /** The host's data directory: the library in `skills/`, the backups in `skill-backups/`, fetches in `skills-tmp/`. */
  dataDir: string;
  warn: (message: string) => void;
  /** The agents, as the library asks of them: which there are, and of what runtime, on which machine. */
  agents?: {
    list(): readonly AgentRecord[];
    get(id: string): AgentRecord | undefined;
  };
  projects?: {
    list(): readonly ProjectRecord[];
    get(id: string): ProjectRecord | undefined;
  };
  /** The primary machine's id. The library is on it, and nothing is placed anywhere else. */
  primary: string;
  /** The user's home, as the runtimes' skills folders are under it. */
  home: string;
  /** The environment the runtimes read their folders from, read each time one is asked for. */
  env: Env;
  now?: (() => number) | undefined;
  /** The git program; the machine's unless a test brings its own. */
  git?: string | undefined;
  /** How git is asked; the host's own way (`git.ts`) unless a test scripts it. */
  runGit?: RunGit | undefined;
  /** Whether a link can be made; `fs.symlink`'s shape, for a test to refuse one. */
  symlink?: Symlink | undefined;
  /** The GitHub base that `owner/repo` is an address of. */
  githubBase?: string | undefined;
  /** How skills.sh is asked; the machine's way unless a test brings its own. */
  fetch?: typeof fetch | undefined;
  /** Where skills.sh is; the real one unless a test says. */
  marketBase?: string | undefined;
  /** How long git has; less in a test. */
  timeouts?:
    | { fetchMs?: number; remoteMs?: number; askMs?: number }
    | undefined;
}

export function skillGit(deps: SkillsDeps): RunGit {
  const git = deps.git ?? "git";
  return (
    deps.runGit ??
    (async (args, cwd, env, limitMs): Promise<string> => {
      const resolved = await runGit(git, [...args], cwd, limitMs, env);
      return resolved;
    })
  );
}
