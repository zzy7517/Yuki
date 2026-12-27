/** Pick only the options this runtime supports. */
import {
  installedSessionCapabilities,
  UnsupportedOptionError,
  type AvailableInstallation,
  type McpServer,
  type RefusedSessionOptions,
  type Runtime,
  type Session,
  type SessionOptions,
} from "@botiverse/oar";
import {
  applyProfileEnvOverlay,
  bugReviewRuntimeOptions,
  leaderOptions,
  type ProfileEnvOverlay,
} from "@yuki/runtimes";
import type { RemoteProfileRef } from "@yuki/remote-protocol";
import { mergeMcpServers } from "@yuki/machine-library/mcp/session";
import type { RustSessionActivation } from "@yuki/client-contracts";
import type { StoredLaunchContextSources } from "./context-sources";
import { rustAccelerationPromptNote } from "@yuki/remote/rust-acceleration";
import { layerfsSessionEnv } from "@yuki/reposcan";
import { replyStyle } from "../reply-style";
import type { Settings } from "../settings";
import type { ProjectRustResolution } from "../rust-acceleration";
import type { AgentSnapshot } from "../agents";
import { ThinRuntime } from "../ssh/thin-runtime";
import { messageOf } from "@yuki/host-core/store";
import { modelForLaunch } from "./model-id";
import type { SessionRecord } from "./store";
import { Unavailable, type TurnOpen, type SessionTools } from "./live";

/**
 * What an open still sends: the effort level, and the agent's instructions. A runtime can refuse
 * one of them only by answering so (`UnsupportedOptionError`, naming it), and the open is tried
 * again with that one left out (`SessionLauncher.#startSession`).
 */
interface Kept {
  effort: boolean;
  appendSystemPrompt: boolean;
  /** A direct chat lets the host answer the runtime's questions. Dropped when the open refuses it. */
  userQuestions: boolean;
  /** A direct chat enables native goals when the runtime accepts them. */
  goals: boolean;
  /** Stop processes the aborted turn started, when the runtime can. */
  endTurnProcessesOnAbort: boolean;
  /** Extra project directories, when the runtime accepts them. */
  additionalDirectories: boolean;
  /** Session-level environment overrides (e.g. Rust build acceleration), when the runtime accepts them. */
  env: boolean;
}

export interface ProjectSessionSettings {
  rust: ProjectRustResolution;
}

/** The session as the runtime's own session list shows it, so a person can tell whose it is. */
function sessionName(name: string): string {
  const clean = name.replaceAll("\0", "").trim();
  return clean === "" ? "Yuki" : clean.slice(0, 80);
}

/** What this runtime, at this version, refuses at open: what every version refuses and what this one adds. */
export function refusalsOf(
  runtime: Runtime,
  installation: AvailableInstallation,
): RefusedSessionOptions {
  const declared = runtime.sessionCapabilities;
  // The helper reads only these members; its parameter asks for a `sessionCapabilities` that a
  // runtime built without `defineRuntime` may lack.
  return declared === undefined
    ? (runtime.refusedSessionOptions ?? {})
    : (installedSessionCapabilities(runtime as never, installation)
        .refusedSessionOptions ?? {});
}

/** Whether this runtime accepts stdio MCP entries at this installation (assumed true when undeclared). */
export function supportsStdioMcp(
  runtime: Runtime,
  installation: AvailableInstallation,
): boolean {
  const transports = runtime.sessionCapabilities?.(installation)?.mcpTransports;
  return transports === undefined || transports.includes("stdio");
}

/**
 * Whether this runtime declares image support before opening a session: `true` (supported),
 * `false` (unsupported), or `undefined` (unknown until the session handshake establishes
 * `Session.capabilities.images`).
 */
export function declaredImages(
  runtime: Runtime,
  installation?: AvailableInstallation,
): boolean | undefined {
  try {
    return runtime.sessionCapabilities?.(
      installation ?? ({} as AvailableInstallation),
    )?.images;
  } catch {
    return undefined;
  }
}

/**
 * Whether an opened session accepts image input. A runtime that declares `images: false` stays
 * false; otherwise the opened session's handshake (`session.capabilities.images`) is
 * authoritative. A reattached session can lack that handshake, so fall back to the declaration.
 */
export function sessionImages(
  session: { readonly capabilities?: Session["capabilities"] | undefined },
  declared: boolean | undefined,
): boolean {
  if (declared === false) {
    return false;
  }
  const images = session.capabilities?.images;
  return typeof images === "boolean" ? images : declared === true;
}

/** Claude's question tool requires an active host answer path. Groups,
 * reviewers and runtimes without that option keep their existing tools. */
export function disallowedToolsFor(
  runtime: string,
  refused: RefusedSessionOptions,
  hostQuestions = false,
): readonly string[] | undefined {
  if (runtime !== "claude") {
    return undefined;
  }
  if (refused.disallowedTools !== undefined) {
    return undefined;
  }
  if (hostQuestions && refused.userQuestions === undefined) {
    return undefined;
  }
  return ["AskUserQuestion"];
}

export function unavailable(
  record: Pick<SessionRecord, "runtime">,
  error: unknown,
): Unavailable {
  return new Unavailable(
    `${record.runtime} could not open the session: ${messageOf(error)}`,
    {
      cause: error,
    },
  );
}

export function sessionInstructions(
  agent: AgentSnapshot,
  style: string,
): string {
  return [agent.instructions.trim(), style].filter(Boolean).join("\n\n");
}

interface SessionLaunch {
  runtime: Runtime;
  installation: AvailableInstallation;
  record: SessionRecord;
  agent: AgentSnapshot;
  name: string;
  effort: string | undefined;
  tools: SessionTools | undefined;
  catalogServers: readonly McpServer[];
  leader: boolean;
  hostQuestions: boolean;
  directories: readonly string[];
  settings: ProjectSessionSettings;
  request?: TurnOpen | undefined;
  localProfileEnv: ProfileEnvOverlay | undefined;
  remoteProfile: RemoteProfileRef | undefined;
  signal: AbortSignal;
}

interface LaunchResult {
  session: Session;
  instructed: boolean;
  rustActivation: RustSessionActivation;
  built: SessionOptions;
  kept: Kept;
}

interface LaunchOptions {
  build: (kept: Kept) => SessionOptions;
  instructed: boolean;
  instructionsChars: number;
  keepsInstructionsOnResume: boolean;
  style: string;
  localRustNoteChars: number;
  bugReview: boolean;
  /** Whether a prompt on this runtime may carry images, if declared before open. */
  images: boolean | undefined;
  initialRustActivation: RustSessionActivation;
  hasLocalRustEnv: boolean;
  /** Whether `env` was added solely for optional host guards/acceleration (safe to drop on refusal). */
  canDropOptionalEnv: boolean;
}

/** Runtime capability negotiation and launch retries. Restrictions are checked again on each attempt. */
export class SessionLauncher {
  constructor(
    private readonly policy: {
      settings: Pick<Settings, "get">;
      primaryId: string;
      isLeader: (record: SessionRecord) => boolean;
      bugReview: (record: SessionRecord) => boolean;
      followsSession: (record: SessionRecord) => boolean;
      warn: (message: string) => void;
    },
  ) {}

  /**
   * What the runtime opens with: the directory, the model, the effort, the conversation to
   * continue, the agent's words as a system prompt where the runtime takes one, and, for a task's
   * session, the host's tools.
   */
  prepare(input: SessionLaunch) {
    const options = this.#options(input);
    return {
      options,
      start: () => this.#startSession(input, options),
      sources: (started: LaunchResult) =>
        launchSources(input, options, started),
    };
  }

  #options({
    runtime,
    installation,
    record,
    agent,
    name,
    effort,
    tools,
    catalogServers,
    leader,
    hostQuestions,
    directories,
    settings: { rust },
    request,
    localProfileEnv,
  }: SessionLaunch): LaunchOptions {
    const refused = refusalsOf(runtime, installation);
    const bugReview = this.policy.bugReview(record);
    const style = replyStyle(this.policy.settings, record.purpose, bugReview);
    // A task's session that would be opened without its tools could never report: it is not opened.
    if (record.taskId !== null && tools?.server === undefined) {
      throw new Unavailable(
        `a session on ${runtime.brand?.name ?? runtime.id} cannot be given the host's tools`,
      );
    }
    // A naming turn asks for a title verbatim: the agent's own chat instructions must not steer it.
    const instructions =
      record.purpose === "naming" ? "" : sessionInstructions(agent, style);
    // A runtime that declares a continued session keeps the instructions it was opened with is
    // not told them again: some refuse the repeat, and what is saved stays in effect.
    const keeps =
      runtime.resumedSessionOptions?.appendSystemPrompt?.omitted === "saved";
    const instructed =
      instructions !== "" &&
      refused.appendSystemPrompt === undefined &&
      (record.nativeId === null || !keeps);
    // Supplying a name can suppress automatic titles or echo our own label on resume.
    const label =
      refused.name === undefined &&
      record.taskId === null &&
      !this.policy.followsSession(record)
        ? sessionName(name)
        : undefined;
    // Resolve local Rust acceleration activation up front; SSH sessions resolve on the SSH host.
    let localRustEnv: Readonly<Record<string, string>> | undefined;
    let localRustNote: string | undefined;
    let initialRustActivation: RustSessionActivation = { status: "off" };
    const isSshRuntime =
      runtime instanceof ThinRuntime &&
      runtime.runtimes.machineId !== this.policy.primaryId;
    if (rust.desired && !isSshRuntime) {
      if (refused.env !== undefined) {
        initialRustActivation = {
          status: "runtime_unsupported",
          reason: refused.env,
        };
        this.policy.warn(
          `[sessions] ${record.runtime} does not support session env (${refused.env}); opening without Rust build acceleration`,
        );
      } else if (rust.local?.ok !== true) {
        initialRustActivation = {
          status: "missing",
          reason:
            rust.local?.reason ??
            "huacnlee/cargo is not installed on this host",
        };
        this.policy.warn(
          `[sessions] Rust build acceleration requested but unavailable: ${initialRustActivation.reason}`,
        );
      } else {
        localRustEnv = rust.local.env;
        initialRustActivation = {
          status: "active",
          version: rust.local.version,
          binaryPath: rust.local.binaryPath,
          pathShadowed: rust.local.pathShadowed,
          loginShellCargoPath: rust.local.loginShellCargoPath,
        };
        if (
          record.purpose !== "naming" &&
          refused.appendSystemPrompt === undefined &&
          (rust.local.pathShadowed || record.runtime === "codex")
        ) {
          localRustNote = rustAccelerationPromptNote(
            rust.local.binaryPath,
            rust.local.pathShadowed,
          );
        }
      }
    }
    const localLayerEnv =
      !isSshRuntime && !leader && refused.env === undefined
        ? layerfsSessionEnv(record.cwd, process.env)
        : undefined;
    const localOptionalEnv =
      localLayerEnv !== undefined || localRustEnv !== undefined
        ? { ...(localLayerEnv ?? {}), ...(localRustEnv ?? {}) }
        : undefined;
    return {
      instructed,
      instructionsChars: instructions.length,
      keepsInstructionsOnResume: keeps,
      style,
      localRustNoteChars: localRustNote?.length ?? 0,
      bugReview,
      images: declaredImages(runtime, installation),
      initialRustActivation,
      hasLocalRustEnv: localRustEnv !== undefined,
      canDropOptionalEnv:
        localOptionalEnv !== undefined &&
        !leader &&
        localProfileEnv === undefined,
      build: (kept) => {
        const model = modelForLaunch(record.model, agent.model);
        // Pending native `toApp` requests are tracked by the daemon and replayed on reattach.
        const asks =
          !bugReview &&
          hostQuestions &&
          kept.userQuestions &&
          refused.userQuestions === undefined;
        const disallowed = disallowedToolsFor(record.runtime, refused, asks);
        const mcpServers = mergeMcpServers(tools?.server, catalogServers, {
          leader,
        });
        const restrictions = bugReview
          ? bugReviewRuntimeOptions(record.runtime)
          : leader
            ? leaderOptions(record.runtime, refused, asks)
            : undefined;
        const baseEnv =
          kept.env && localOptionalEnv !== undefined
            ? { ...localOptionalEnv, ...(restrictions?.env ?? {}) }
            : restrictions?.env;
        const env =
          localProfileEnv === undefined
            ? baseEnv
            : applyProfileEnvOverlay(baseEnv, localProfileEnv);
        const systemParts = [
          ...(kept.appendSystemPrompt && instructed ? [instructions] : []),
          ...(kept.appendSystemPrompt && kept.env && localRustNote !== undefined
            ? [localRustNote]
            : []),
        ];
        const appendSystemPrompt =
          systemParts.length > 0 ? systemParts.join("\n\n") : undefined;
        return {
          cwd: record.cwd,
          ...(model === null ? {} : { model }),
          ...(kept.effort && effort !== undefined ? { effort } : {}),
          ...(record.nativeId === null ? {} : { resume: record.nativeId }),
          ...(request?.forkFrom === undefined
            ? {}
            : {
                resume: request.forkFrom,
                fork:
                  request.forkThrough !== undefined &&
                  request.forkThrough !== ""
                    ? { through: request.forkThrough }
                    : {},
              }),
          ...(request?.outputSchema === undefined
            ? {}
            : { outputSchema: request.outputSchema }),
          // Told on every open, continued or not: a continued conversation that is not told keeps
          // the words only until its next compaction, and then forgets them — unless the runtime
          // declares the saved ones stay (`keeps`), or answered that it would not take them.
          ...(appendSystemPrompt === undefined ? {} : { appendSystemPrompt }),
          ...(label === undefined ? {} : { name: label }),
          ...(mcpServers.length === 0 ? {} : { mcpServers }),
          ...(asks ? { userQuestions: "host" as const } : {}),
          ...(record.taskId === null &&
          hostQuestions &&
          kept.goals &&
          refused.goals === undefined
            ? { goals: true as const }
            : {}),
          ...(kept.endTurnProcessesOnAbort &&
          refused.endTurnProcessesOnAbort === undefined
            ? { endTurnProcessesOnAbort: true as const }
            : {}),
          ...(kept.additionalDirectories &&
          directories.length > 0 &&
          refused.additionalDirectories === undefined
            ? { additionalDirectories: directories }
            : {}),
          ...(restrictions !== undefined
            ? restrictions
            : disallowed === undefined
              ? {}
              : { disallowedTools: disallowed }),
          ...(env === undefined ? {} : { env }),
        };
      },
    };
  }

  /**
   * The runtime session this record opens, with what the runtime took of it: an option refused at
   * open is left out and the open tried again, once per option, so that a runtime that says so
   * only in its answer does not fail the turn. What the agent's instructions cost is in
   * `instructed`: a turn opened without them says them itself (`Sessions.run`).
   */
  async #startSession(
    {
      runtime,
      installation,
      effort,
      record,
      settings: { rust },
      signal,
      remoteProfile,
      agent: { profileId: localProfileId },
    }: SessionLaunch,
    options: LaunchOptions,
  ): Promise<LaunchResult> {
    // On a daemon-hosted machine (SSH or local SessionBroker) the session is opened by hostId.
    const isSsh =
      runtime instanceof ThinRuntime &&
      runtime.runtimes.machineId !== this.policy.primaryId;
    const remoteRust =
      rust.desired && isSsh
        ? {
            rustAcceleration: {
              enabled: true,
              includePromptHint: record.purpose !== "naming",
            },
          }
        : undefined;
    const open = async (built: SessionOptions): Promise<Session> => {
      if (!(runtime instanceof ThinRuntime)) {
        return runtime.session(installation, built);
      }
      const session = await runtime.runtimes.open(
        runtime,
        installation,
        built,
        record.id,
        {
          ...remoteRust,
          ...(remoteProfile === undefined ? {} : { profile: remoteProfile }),
          ...(remoteProfile === undefined &&
          localProfileId !== null &&
          localProfileId !== undefined
            ? { profileId: localProfileId }
            : {}),
          rustSignature: rust.signature,
          runtimeLibrary:
            isSsh &&
            record.purpose !== "naming" &&
            !this.policy.isLeader(record) &&
            !this.policy.bugReview(record),
        },
      );
      return session;
    };
    const kept: Kept = {
      effort: true,
      appendSystemPrompt: true,
      userQuestions: true,
      goals: true,
      endTurnProcessesOnAbort: true,
      additionalDirectories: true,
      env: true,
    };
    let rustActivation = options.initialRustActivation;
    for (;;) {
      try {
        signal.throwIfAborted();
        const built = options.build(kept);
        const session = await open(built);
        if (isSsh && runtime instanceof ThinRuntime) {
          rustActivation =
            runtime.runtimes.rustActivationOf(session.id) ??
            (rust.desired
              ? {
                  status: "missing",
                  reason:
                    "Remote daemon did not report Rust build acceleration status.",
                }
              : { status: "off" });
        }
        return {
          session,
          instructed: options.instructed && kept.appendSystemPrompt,
          rustActivation,
          built,
          kept: { ...kept },
        };
      } catch (error) {
        // The runtime does not accept session-level env overrides: fall back to the default
        // toolchain cleanly without failing the session, and record the refusal honestly.
        // Never drop `env` when it carries mandatory Leader launch restrictions (`!canDropOptionalEnv`).
        const refusedEnv =
          options.canDropOptionalEnv &&
          kept.env &&
          error instanceof UnsupportedOptionError &&
          error.option === "env";
        if (refusedEnv) {
          kept.env = false;
          if (options.hasLocalRustEnv) {
            rustActivation = {
              status: "runtime_unsupported",
              reason: error.message,
            };
          }
          this.policy.warn(
            options.hasLocalRustEnv
              ? `[sessions] ${record.runtime} refused session env; opening without Rust build acceleration`
              : `[sessions] ${record.runtime} refused session env; opening without LayerFS env guards`,
          );
          continue;
        }
        // The model does not take the level (its list was stale, or it said nothing): the turn runs
        // on the model's own default rather than not at all.
        const refusedEffort =
          kept.effort &&
          effort !== undefined &&
          (error instanceof UnsupportedOptionError
            ? error.option === "effort"
            : error instanceof Error && error.message.includes(effort));
        if (refusedEffort) {
          kept.effort = false;
          this.policy.warn(
            `[sessions] ${record.runtime} would not take effort ${effort}; the session opens on the model's default`,
          );
          continue;
        }
        // The instructions a runtime would not be given twice: a continued session keeps the ones
        // it was opened with, and a new one is told them in the turn's words instead.
        const refusedCleanup =
          kept.endTurnProcessesOnAbort &&
          error instanceof UnsupportedOptionError &&
          error.option === "endTurnProcessesOnAbort";
        if (refusedCleanup) {
          kept.endTurnProcessesOnAbort = false;
          this.policy.warn(
            `[sessions] ${record.runtime} would not clean up processes when a turn is stopped`,
          );
          continue;
        }
        const refusedDirectories =
          kept.additionalDirectories &&
          error instanceof UnsupportedOptionError &&
          error.option === "additionalDirectories";
        if (refusedDirectories) {
          kept.additionalDirectories = false;
          this.policy.warn(
            `[sessions] ${record.runtime} would not take the conversation's other directories`,
          );
          continue;
        }
        const refusedGoals =
          kept.goals &&
          error instanceof UnsupportedOptionError &&
          error.option === "goals";
        if (refusedGoals) {
          kept.goals = false;
          this.policy.warn(
            `[sessions] ${record.runtime} would not take native goals; the session opens without them`,
          );
          continue;
        }
        const refusedQuestions =
          kept.userQuestions &&
          error instanceof UnsupportedOptionError &&
          error.option === "userQuestions";
        if (refusedQuestions) {
          kept.userQuestions = false;
          this.policy.warn(
            `[sessions] ${record.runtime} would not let the host answer its questions; they stay the runtime's`,
          );
          continue;
        }
        const refusedInstructions =
          kept.appendSystemPrompt &&
          options.instructed &&
          error instanceof UnsupportedOptionError &&
          error.option === "appendSystemPrompt";
        if (!refusedInstructions) {
          throw error;
        }
        kept.appendSystemPrompt = false;
        this.policy.warn(
          record.nativeId === null
            ? `[sessions] ${record.runtime} would not take the agent's instructions; the turn says them itself`
            : `[sessions] ${record.runtime} would not take the agent's instructions again; it keeps the ones it was opened with`,
        );
      }
    }
  }

  async installed(
    runtime: Runtime,
    record: Pick<SessionRecord, "runtime">,
    machineId: string | null = null,
  ): Promise<AvailableInstallation> {
    let found;
    try {
      found = await runtime.installation?.();
    } catch (error) {
      throw unavailable(record, error);
    }
    if (found?.kind === "available") {
      return found;
    }
    const where = machineId === null ? "this machine" : "that SSH host";
    throw new Unavailable(
      found?.kind === "not_found"
        ? `${runtime.brand.name} is not installed on ${where}`
        : found === undefined
          ? `${runtime.brand.name} cannot be looked for on ${where}`
          : `${runtime.brand.name} cannot run there: ${found.reason}`,
    );
  }
}

function rustNoteLength(
  record: SessionRecord,
  started: LaunchResult,
  options: LaunchOptions,
): number {
  if (!started.kept.appendSystemPrompt) {
    return 0;
  }
  if (started.kept.env && options.localRustNoteChars > 0) {
    return options.localRustNoteChars;
  }
  const activation = started.rustActivation;
  if (
    activation.status !== "active" ||
    record.purpose === "naming" ||
    typeof activation.binaryPath !== "string" ||
    !activation.binaryPath ||
    !(activation.pathShadowed === true || record.runtime === "codex")
  ) {
    return 0;
  }
  return rustAccelerationPromptNote(
    activation.binaryPath,
    activation.pathShadowed === true,
  ).length;
}

/** Record what the runtime actually accepted, including fallbacks after option retries. */
function launchSources(
  { record, leader }: SessionLaunch,
  activeOptions: LaunchOptions,
  started: LaunchResult,
): Omit<StoredLaunchContextSources, "observedAt"> {
  const rustNoteChars = rustNoteLength(record, started, activeOptions);
  const wasResumed = record.nativeId !== null;
  const launchInstructionsMode = started.instructed
    ? ("appendSystemPrompt" as const)
    : wasResumed && activeOptions.keepsInstructionsOnResume
      ? ("keptOnResume" as const)
      : ("firstTurn" as const);
  const mcpNames = started.built.mcpServers?.map((srv) => srv.name) ?? [];
  const extraDirs = started.built.additionalDirectories ?? [];
  const disallowed = started.built.disallowedTools ?? [];
  return {
    runtime: record.runtime,
    supportsBreakdown: started.session.contextBreakdown !== undefined,
    ...(activeOptions.instructionsChars > 0
      ? {
          instructions: {
            chars: activeOptions.instructionsChars,
            mode: launchInstructionsMode,
            ...(activeOptions.style !== "" ? { hasProjectStyle: true } : {}),
          },
        }
      : {}),
    ...(rustNoteChars > 0
      ? { rustAcceleration: { chars: rustNoteChars } }
      : {}),
    ...(mcpNames.length > 0 ? { mcpServers: mcpNames } : {}),
    ...(extraDirs.length > 0 ? { additionalDirectories: extraDirs } : {}),
    ...(disallowed.length > 0 ? { disallowedTools: disallowed } : {}),
    ...(activeOptions.bugReview
      ? { restriction: "bug_review" as const }
      : leader
        ? { restriction: "leader" as const }
        : {}),
  };
}
