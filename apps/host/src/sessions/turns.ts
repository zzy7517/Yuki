import type { BloodSessionStartOptions } from "./blood/drivers";
import type { SessionState } from "./session-state";
import type { SessionConnections } from "./connections";
import { SessionOpening } from "./opening";
import type { SessionRecord } from "./store";
import type { AgentSnapshot } from "../agents";
import {
  type TurnOpen,
  type Live,
  Unavailable,
  type TurnOptions,
  type RunOutcome,
  Gone,
} from "./live";
import { modelIdOf } from "./model-id";
import type { InputImage, InputOrigin } from "@yuki/runtimes";
import type { StoredTurnContextSources } from "./context-sources";
import { sessionInstructions } from "./launch";

export class SessionTurns {
  readonly #state: SessionState;
  readonly #connections: SessionConnections;
  readonly #opening: SessionOpening;
  constructor(state: SessionState, connections: SessionConnections) {
    this.#state = state;
    this.#connections = connections;
    this.#opening = new SessionOpening(connections);
  }

  /* ---------------------------------------------------------------- running */

  /**
   * The open runtime session for this one: the one already open, resumed, or newly opened. One
   * whose process ended between the turns is let go first, and the conversation is opened again:
   * what comes back is a session a turn can run in, and the one the caller keeps is the one that
   * runs (the runtime's own may be gone, and then it is a new session).
   */
  async open(
    record: SessionRecord,
    agent: AgentSnapshot,
    name: string,
    turn?: TurnOpen,
  ): Promise<Live> {
    // A project session can serve several chats. Reopen on a change in either
    // direction, including returning to a chat with no local override.
    const override = agent.modelOverride ?? null;
    if (
      override !== null &&
      override !== "" &&
      !override.startsWith(`${agent.runtime}:`)
    ) {
      throw new Unavailable("The agent runtime changed. Choose another model.");
    }
    const changedModel = (record.modelOverride ?? null) !== override;
    const leader = this.#state.isLeader(record) || turn?.restrictFork === true;
    const live = await this.#state.lifecycle.open(record, async (signal) => {
      const settings =
        await this.#connections.runtimes.resolveProjectSettings(record);
      signal.throwIfAborted();
      const { rust } = settings;
      const open = this.#state.live.get(record.id);
      if (open !== undefined) {
        // The same conversation to the runtime, in other directories or under a changed Rust
        // toolchain configuration: release the old process and reopen/resume with the new one.
        if (
          !open.gone &&
          (changedModel ||
            open.leader !== leader ||
            open.profileId !== (agent.profileId ?? null) ||
            !sameDirectories(open.directories, turn?.additionalDirectories) ||
            open.rustSignature !== rust.signature ||
            (open.draining && !open.running && !open.hasWork))
        ) {
          if (!open.draining) {
            this.#state.options.warn(
              open.rustSignature !== rust.signature
                ? `[sessions] Rust build acceleration configuration changed; ${record.runtime} is opened again with the updated toolchain`
                : `[sessions] the role or working directories changed; ${record.runtime} is opened again there`,
            );
          }
        } else if (!open.gone) {
          open.watchAsk(turn?.onAsk);
          return open;
        }
        await this.#state.lifecycle.release(open);
      }
      signal.throwIfAborted();
      if (changedModel || (override !== null && override !== "")) {
        record.model = modelIdOf(override ?? agent.model);
        record.modelOverride = override;
        this.#state.records.saveModelOverride(record);
      }
      const started = await this.#opening.openRuntime({
        first: record,
        agent,
        name,
        settings,
        signal,
        request: turn,
      });
      signal.throwIfAborted();
      if (
        started.leader !==
        (this.#state.isLeader(record) || turn?.restrictFork === true)
      ) {
        await this.#state.lifecycle.release(started);
        throw new Unavailable("Leader changed while opening. Retry.");
      }
      return started;
    });
    // A waiter asking for a different role must leave the owner's process alone.
    if (live.leader !== leader) {
      throw new Unavailable("Leader changed while opening. Retry.");
    }

    live.watchAsk(turn?.onAsk);
    return live;
  }

  #isRestricted(record: SessionRecord, turn?: TurnOpen): boolean {
    return this.#state.isLeader(record) || turn?.restrictFork === true;
  }

  async #bloodLaunch(
    record: SessionRecord,
    agent: AgentSnapshot,
    turn?: TurnOpen,
  ): Promise<BloodSessionStartOptions | null> {
    const { options } = this.#state;
    if (options.bloodLaunch === undefined) {
      return null;
    }
    if (
      options.isBloodSession !== undefined &&
      !options.isBloodSession(record, agent)
    ) {
      return null;
    }
    const modelOverride =
      agent.modelOverride === "" ? null : (agent.modelOverride ?? null);
    const model =
      modelOverride !== null || (record.modelOverride ?? null) !== null
        ? modelIdOf(modelOverride ?? agent.model)
        : record.model;
    if (
      modelOverride !== null &&
      !modelOverride.startsWith(`${agent.runtime}:`)
    ) {
      throw new Unavailable("The agent runtime changed. Choose another model.");
    }
    const requestedRestricted = this.#isRestricted(record, turn);
    let profileRef:
      | { readonly id: string; readonly sharedHostAssets: boolean }
      | undefined = undefined;
    let profileHome: string | undefined = undefined;
    if (agent.profileId !== undefined && agent.profileId !== null) {
      const profile = options.runtimeProfiles?.requireFor(
        agent.profileId,
        agent.machineId ?? options.primary.id,
        record.runtime,
      );
      if (profile === undefined) {
        throw new Unavailable(
          "Isolated account profiles are unavailable on this host.",
        );
      }
      profileRef = {
        id: profile.id,
        sharedHostAssets: profile.sharedHostAssets,
      };
      if ((agent.machineId ?? options.primary.id) === options.primary.id) {
        const prepared = await options.runtimeProfiles?.prepareLocal(profile);
        profileHome = prepared?.home;
      }
    }
    const launch = await options.bloodLaunch({ ...record, model }, agent, {
      profileHome,
      restricted: requestedRestricted,
    });
    if (launch === null) {
      return null;
    }
    const restricted = launch.restricted === true || requestedRestricted;
    if (launch.driverProtocol === "acp") {
      if (
        profileRef !== undefined &&
        (launch.hasProfileEnv !== true ||
          launch.envPairs === undefined ||
          launch.envPairs.length === 0)
      ) {
        throw new Unavailable(
          "Native ACP isolated profiles require verified hasProfileEnv and envPairs.",
        );
      }
      if (restricted && launch.leaderEnforcement !== "verified") {
        throw new Unavailable(
          "Native ACP Leader restrictions require verified leaderEnforcement.",
        );
      }
    }
    return {
      ...launch,
      restricted,
      modelOverride,
      ...(profileRef === undefined ? {} : { profile: profileRef }),
    };
  }

  /**
   * When `record` + `agent` route to a `session.engineV1` Blood Broker, ensures the broker is
   * connected and the session is opened on Blood without instantiating legacy TS `Live`/`Fold`.
   * Returns `null` when the session belongs on the legacy Node/SSH path.
   */
  async ensureBloodSession(
    record: SessionRecord,
    agent: AgentSnapshot,
  ): Promise<SessionRecord | null> {
    const bloodLaunch = await this.#bloodLaunch(record, agent);
    if (bloodLaunch === null) {
      return null;
    }
    if (
      !this.#state.blood.ready &&
      this.#state.options.localDaemon !== undefined
    ) {
      await this.#state.options.localDaemon.ensureConnected();
    }
    if (!this.#state.blood.ready) {
      throw new Unavailable("Blood session engine unavailable");
    }
    const active = this.#state.records.get(record.id) ?? record;
    await this.#state.blood.ensureSession(active, bloodLaunch);
    return this.#state.records.get(record.id) ?? active;
  }

  /**
   * The turn a reply is: given to the runtime, folded on the way, ended as the runtime ended it.
   * The record the turn ran in is in the answer: the side may have moved to a new session on the way.
   *
   * `go` is asked once the runtime session is open and before it is given the words: a reply that
   * was stopped while the session was being opened says false there, and nothing is asked of the
   * runtime.
   */
  async run(
    record: SessionRecord,
    agent: AgentSnapshot,
    text:
      | string
      | ((live: Pick<Live, "takesImages">) => Promise<{
          prompt: string;
          images: readonly InputImage[];
          contextSources?: StoredTurnContextSources | undefined;
        }>),
    name: string,
    hooks: TurnOptions &
      Pick<TurnOpen, "onAsk"> & {
        go?: () => boolean;
        onStart?: (start: { runFrom: number; sessionId: string }) => void;
        /** Images for the turn's first prompt. */
        images?: readonly InputImage[];
      } = {},
  ): Promise<RunOutcome & { record: SessionRecord }> {
    // Said before the session is opened: its tools are served while it opens, and read it; and a
    // title the runtime reports as it opens names this chat (`ChatTitles.chatOf`).
    if (hooks.chat !== undefined) {
      record.spokeIn = hooks.chat;
      const open = this.#state.live.get(record.id);
      if (open !== undefined) {
        open.record.spokeIn = hooks.chat;
      }
    }
    // Said before the session is opened too: its tools are served while it opens.
    this.#state.tools.setTurn(record, hooks.chat, hooks.request);

    // Blood `session.engineV1` production cutover: route directly through Blood `SessionEngine`
    // for BOTH plain string and lazy/function-generated inputs without instantiating legacy TS `Live` or `Fold`.
    const requestedRestricted = this.#isRestricted(record, hooks);
    const bloodLaunch = await this.#bloodLaunch(record, agent, hooks);
    if (bloodLaunch !== null) {
      if (
        !this.#state.blood.ready &&
        this.#state.options.localDaemon !== undefined
      ) {
        await this.#state.options.localDaemon.ensureConnected();
      }
      if (this.#state.blood.ready) {
        if (hooks.go !== undefined && !hooks.go()) {
          return { end: { status: "aborted" }, rows: [], record };
        }
        if ((hooks.images?.length ?? 0) > 0) {
          throw new Unavailable("Blood sessions do not support image input");
        }
        let preparedContextSources: StoredTurnContextSources | undefined =
          hooks.contextSources;
        let preparedPrompt: string | undefined =
          typeof text === "string" ? text : undefined;
        if (typeof text === "function") {
          const built = await text({ takesImages: false });
          if (built.images.length > 0) {
            throw new Unavailable("Blood sessions do not support image input");
          }
          preparedContextSources = built.contextSources ?? hooks.contextSources;
          preparedPrompt = built.prompt;
          if (hooks.go !== undefined && !hooks.go()) {
            return { end: { status: "aborted" }, rows: [], record };
          }
        }
        const rawPrompt = preparedPrompt ?? "";
        const goal =
          hooks.verbatim === true &&
          hooks.hostQuestions === true &&
          (record.taskId === null || record.taskId === "")
            ? /^\/goal(?:\s+(.+))?$/iu.exec(rawPrompt)
            : null;
        let goalAction: string | undefined = undefined;
        let finalPrompt = rawPrompt;
        if (goal) {
          await this.#state.blood.ensureSession(record, bloodLaunch);
          const result = await this.#state.blood.controls.goalCommand(
            record,
            goal[1] ?? "",
          );
          if ("controlText" in result) {
            return {
              end: { status: "completed" },
              rows: [],
              record: this.#state.records.get(record.id) ?? record,
              controlText: result.controlText,
            };
          }
          if (hooks.go !== undefined && !hooks.go()) {
            return { end: { status: "aborted" }, rows: [], record };
          }
          finalPrompt = result.objective;
          goalAction = result.goalAction;
        }
        return this.#state.blood.runTurn(record, finalPrompt, bloodLaunch, {
          goalAction,
          go: hooks.go,
          taskRunId: hooks.taskRunId ?? null,
          onAsk: hooks.onAsk,
          onStart: (start) => {
            if (this.#isRestricted(record, hooks) !== requestedRestricted) {
              throw new Unavailable("Leader changed while opening. Retry.");
            }
            if (preparedContextSources !== undefined) {
              this.#state.records.saveTurnContextSources(
                start.sessionId,
                preparedContextSources,
              );
            }
            hooks.onStart?.(start);
          },
        });
      }
      throw new Unavailable("Blood session engine unavailable");
    }

    let first = await this.open(record, agent, name, hooks);
    first.chat = hooks.chat ?? null;
    first.record.spokeIn = hooks.chat ?? null;
    let prepared:
      | {
          prompt: string;
          images: readonly InputImage[];
          contextSources?: StoredTurnContextSources | undefined;
        }
      | undefined = undefined;
    for (let attempt = 0; ; attempt++) {
      if (hooks.go !== undefined && !hooks.go()) {
        return { end: { status: "aborted" }, rows: [], record: first.record };
      }
      try {
        if (prepared === undefined) {
          prepared =
            typeof text === "function"
              ? await text(first)
              : { prompt: text, images: hooks.images ?? [] };
          if (hooks.go !== undefined && !hooks.go()) {
            return {
              end: { status: "aborted" },
              rows: [],
              record: first.record,
            };
          }
        }
        // Prompt commands (including Claude /goal and /loop) stay verbatim.
        // Structured goals use the runtime's control channel and an ordinary
        // first prompt, so the initiating turn is tracked like any other.
        const goal =
          hooks.verbatim === true &&
          hooks.hostQuestions === true &&
          (record.taskId === null || record.taskId === "") &&
          (first.session.goal ||
            record.runtime === "codex" ||
            record.runtime === "dsh")
            ? /^\/goal(?:\s+(.+))?$/iu.exec(prepared.prompt)
            : null;
        let prompt = prepared.prompt;
        if (goal) {
          const result = await first.goalCommand(goal[1] ?? "");
          if ("controlText" in result) {
            return {
              end: { status: "completed" },
              rows: [],
              record: first.record,
              controlText: result.controlText,
            };
          }
          if (hooks.go && !hooks.go()) {
            return {
              end: { status: "aborted" },
              rows: [],
              record: first.record,
            };
          }
          prompt = result.objective;
        }
        const words =
          hooks.verbatim === true || first.instructed || first.resumed
            ? prompt
            : withInstructions(
                prompt,
                sessionInstructions(agent, first.fallbackStyle),
              );
        const turnSources = prepared.contextSources ?? hooks.contextSources;
        const activeSession = first;
        const onStart =
          (activeSession.fallbackStyle && hooks.verbatim !== true) ||
          turnSources !== undefined
            ? (start: { runFrom: number; sessionId: string }): void => {
                if (activeSession.fallbackStyle && hooks.verbatim !== true) {
                  activeSession.fallbackStyle = "";
                }
                if (turnSources !== undefined) {
                  this.#state.records.saveTurnContextSources(
                    start.sessionId,
                    turnSources,
                  );
                }
                hooks.onStart?.(start);
              }
            : hooks.onStart;
        return {
          ...(await first.prompt(
            words,
            onStart,
            prepared.images,
            hooks.origin,
            hooks.taskRunId ?? null,
          )),
          record: first.record,
        };
      } catch (error) {
        // The process ended between the turns: open the conversation again, and give it the words.
        if (!(error instanceof Gone) || attempt > 0) {
          throw error;
        }
        await this.#state.lifecycle.release(first);
        first = await this.open(record, agent, name, hooks);
        first.chat = hooks.chat ?? null;
        first.record.spokeIn = hooks.chat ?? null;
        if (typeof text === "function") {
          prepared = undefined;
        }
      }
    }
  }

  /**
   * Compact this session. `Session.compact` when the runtime has it; otherwise the text is a
   * prompt, which is how a slash command runs.
   */
  async compact(
    record: SessionRecord,
    agent: AgentSnapshot,
    text: string,
    name: string,
    hooks: TurnOpen & {
      go?: () => boolean;
      onStart?: (start: { runFrom: number; sessionId: string }) => void;
      origin?: InputOrigin;
    } = {},
  ): Promise<RunOutcome & { record: SessionRecord }> {
    const bloodLaunch = await this.#bloodLaunch(record, agent, hooks);
    if (bloodLaunch !== null) {
      if (
        !this.#state.blood.ready &&
        this.#state.options.localDaemon !== undefined
      ) {
        await this.#state.options.localDaemon.ensureConnected();
      }
      if (!this.#state.blood.ready) {
        throw new Unavailable("Blood session engine unavailable");
      }
      return this.#state.blood.compact(record, bloodLaunch, hooks);
    }
    const live = await this.open(record, agent, name, hooks);
    if (hooks.go !== undefined && !hooks.go()) {
      return { end: { status: "aborted" }, rows: [], record: live.record };
    }
    return {
      ...(await live.compact(text, hooks.onStart, hooks.origin)),
      record: live.record,
    };
  }
}

/**
 * Give standing instructions inline when the runtime takes no system prompt.
 */
function withInstructions(text: string, instructions: string): string {
  return instructions === ""
    ? text
    : `[instructions: hold for this whole conversation]\n${instructions}\n[/instructions]\n\n${text}`;
}

/** Whether an open session was opened with just these directories besides its own. */
function sameDirectories(
  opened: readonly string[],
  asked: readonly string[] | undefined,
): boolean {
  const wanted = [...(asked ?? [])];
  return (
    opened.length === wanted.length &&
    opened.every((one) => wanted.includes(one))
  );
}
