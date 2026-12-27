import {
  SessionNotFoundError,
  SessionUnavailableError,
  type Session,
} from "@botiverse/oar";
import type { SessionRecord } from "./store";
import type { AgentSnapshot } from "../agents";
import {
  type ProjectSessionSettings,
  refusalsOf,
  supportsStdioMcp,
  unavailable,
  sessionImages,
} from "./launch";
import { type TurnOpen, type Live, Unavailable } from "./live";
import type { SessionConnections } from "./connections";
import { effortFor, effortsFor, leaderOptions } from "@yuki/runtimes";
import { messageOf } from "@yuki/host-core/store";
import { sessionProfile } from "./session-profile";
import { modelForLaunch } from "./model-id";

/** Whether a failed resume means the runtime no longer has the conversation to continue. */
function isUnlistedResume(error: unknown): boolean {
  // Kept but held by another process is another matter, and not this one.
  return (
    error instanceof SessionNotFoundError ||
    (error instanceof SessionUnavailableError && error.reason === "archived")
  );
}
async function refreshGoal(goal: NonNullable<Session["goal"]>): Promise<void> {
  try {
    await goal.read();
  } catch {
    // A goal can disappear while the daemon is reconnecting. The next event refreshes it.
  }
}
interface LaunchInput {
  first: SessionRecord;
  agent: AgentSnapshot;
  name: string;
  settings: ProjectSessionSettings;
  signal: AbortSignal;
  request?: TurnOpen | undefined;
}
export class SessionOpening {
  readonly #connections: SessionConnections;
  readonly #state;

  constructor(connections: SessionConnections) {
    this.#connections = connections;
    this.#state = connections.state;
  }

  /* ---------------------------------------------------------------- opening a runtime session */

  async openRuntime({
    first,
    agent,
    name,
    settings,
    signal,
    request,
  }: LaunchInput): Promise<Live> {
    const hostQuestions = request?.hostQuestions === true;
    const onAsk = request?.onAsk;
    const directories = request?.additionalDirectories ?? [];
    const machineId = this.#connections.runtimes.machineNamed(agent.machineId);
    if (machineId === null && this.#state.options.localDaemon !== undefined) {
      await this.#state.options.localDaemon.ensureConnected();
    }
    signal.throwIfAborted();
    const remote = this.#connections.runtimes.daemonFor(agent.machineId);
    const runtime =
      remote !== null
        ? remote.get(first.runtime)
        : this.#connections.runtimes.runtimeOf(first.runtime, null);
    if (runtime === undefined) {
      throw new Unavailable(
        machineId === null
          ? `${first.runtime} is not a runtime this machine has`
          : `${first.runtime} is not a runtime that SSH host has`,
      );
    }
    const installation = await this.#connections.runtimes.launcher.installed(
      runtime,
      first,
      machineId,
    );
    signal.throwIfAborted();
    if (request?.forkFrom !== undefined && first.nativeId !== null) {
      throw new Unavailable("A fork requires a fresh session");
    }
    const refused = refusalsOf(runtime, installation);
    if (request?.forkFrom !== undefined && refused.fork !== undefined) {
      throw new Unavailable(refused.fork);
    }
    if (
      request?.outputSchema !== undefined &&
      refused.outputSchema !== undefined
    ) {
      throw new Unavailable(refused.outputSchema);
    }
    // A level nobody asked for needs no list from the runtime (which can be slow to give one).
    const askEffort =
      agent.thinkingLevel === null
        ? undefined
        : effortFor(
            agent.thinkingLevel,
            remote === null
              ? await effortsFor(
                  this.#state.options.runtimes,
                  first.runtime,
                  first.model,
                )
              : await remote.effortsFor(first.runtime, first.model),
          );
    signal.throwIfAborted();
    const leader =
      this.#state.isLeader(first) || request?.restrictFork === true;
    if (leader) {
      try {
        leaderOptions(first.runtime, refused, false);
      } catch (error) {
        throw new Unavailable(messageOf(error));
      }
    }
    const { tools, catalogServers, detach } = await this.#state.tools.acquire(
      first,
      signal,
      {
        leader,
        agentId: agent.id,
        bridge:
          machineId === null &&
          remote === null &&
          refused.mcpServers === undefined &&
          refused.mcpServerCredentials !== undefined &&
          supportsStdioMcp(runtime, installation),
      },
    );
    let opened: Session | undefined = undefined;
    let live: Live | undefined = undefined;
    let registered = false;
    try {
      signal.throwIfAborted();
      this.#keepLaunchModel(first, agent.model);
      const { rust } = settings;
      const { localProfileEnv, remoteProfileRef } =
        agent.profileId === null || agent.profileId === undefined
          ? {}
          : await sessionProfile(
              this.#state,
              runtime,
              first,
              agent.profileId,
              agent.machineId,
              refused,
            );
      signal.throwIfAborted();
      const launch = {
        runtime,
        installation,
        agent,
        name,
        effort: askEffort,
        tools,
        catalogServers,
        leader,
        hostQuestions,
        directories,
        settings,
        signal,
        localProfileEnv,
        remoteProfile: remoteProfileRef,
      };
      let record = first;
      let attempt = this.#connections.runtimes.launcher.prepare({
        ...launch,
        record,
        request,
      });
      let started: Awaited<ReturnType<typeof attempt.start>> | undefined =
        undefined;
      try {
        started = await attempt.start();
      } catch (error) {
        signal.throwIfAborted();
        if (record.nativeId === null || !isUnlistedResume(error)) {
          throw unavailable(record, error);
        }
        this.#state.options.warn(
          `[sessions] ${record.runtime} no longer has session ${record.nativeId}; the conversation starts a new one`,
        );
        record = this.#replace(record);
        // A replacement starts fresh, without the original turn's fork or output schema.
        attempt = this.#connections.runtimes.launcher.prepare({
          ...launch,
          record,
        });
        started = await attempt.start();
      }
      const activeOptions = attempt.options;
      const { session } = started;
      opened = session;
      signal.throwIfAborted();
      if (request?.forkFrom !== undefined && session.id === request.forkFrom) {
        throw new Unavailable("The runtime did not create a separate session");
      }
      const wasResumed = record.nativeId !== null;
      live = this.#connections.makeLive(record, remote, {
        session,
        resumed: wasResumed,
        leader,
        instructed: started.instructed,
        fallbackStyle:
          started.instructed || wasResumed ? "" : activeOptions.style,
        tools,
        images: sessionImages(session, activeOptions.images),
        directories,
        rustSignature: rust.signature,
        rustActivation: started.rustActivation,
        profileId: agent.profileId ?? null,
        ...(onAsk === undefined ? {} : { onAsk }),
      });
      this.#state.records.saveLaunch(
        record,
        session.id,
        remote === null ? null : (session.records().at(-1)?.seq ?? null),
        attempt.sources(started),
      );
      this.#connections.runtimes.rustActivations.set(
        record.id,
        started.rustActivation,
      );
      this.#state.lifecycle.register(live, signal);
      registered = true;
      detach();
      void this.#connections.accounting.captureNativeFile(live);
      if (live.resumed) {
        await this.#connections.accounting.reconcile(
          record,
          null,
          remote,
          session,
        );
      }
      signal.throwIfAborted();
      // A resumed session may already have a goal. The report arrives as `goal_changed`.
      if (session.goal !== undefined) {
        void refreshGoal(session.goal);
      }
      return live;
    } catch (error) {
      if (!registered) {
        // Nothing in the live map owns an uncommitted launch. This also
        // covers a CLI returning after its caller has been cancelled.
        if (live) {
          await this.#state.monitor(
            live.release(),
            "[sessions] launch cleanup failed",
          );
        } else {
          await tools?.close();
          // Preserve the daemon process across host shutdown and never
          // dispose a fork source returned by a broken runtime adapter.
          if (
            opened &&
            !(remote && this.#state.lifecycle.stopping) &&
            ![...this.#state.live.values()].some(
              (one) => one.session === opened,
            )
          ) {
            await this.#state.monitor(
              opened.dispose(),
              "[sessions] launch cleanup failed",
            );
          }
        }
      }
      throw error;
    } finally {
      detach();
    }
  }

  /** A stored display name is put back to the agent's id before the next launch. */
  #keepLaunchModel(record: SessionRecord, agentModel: string | null): void {
    const launch = modelForLaunch(record.model, agentModel);
    if (record.model === launch) {
      return;
    }
    record.model = launch;
    this.#state.records.saveModel(record.id, launch);
  }

  /** The side of the conversation moves to a new session: the runtime's own is gone. */
  #replace(record: SessionRecord): SessionRecord {
    const next = this.#state.records.replace(record);
    this.#state.hide(record.id);
    this.#state.views.show(next);
    return next;
  }
}
