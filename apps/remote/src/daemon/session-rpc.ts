import type { ControlOutcome, GoalSetOptions, Session } from "@botiverse/oar";
import {
  ErrorCode,
  errorMessage,
  type ControlAnswers,
  type Members,
  type MethodName,
  type ParamsOf,
  type ReplyOf,
  type ToldOutcome,
} from "@yuki/remote-protocol";
import { isValidProfileId, nativeUsage } from "@yuki/runtimes";
import type { Bridge, Client, Entry } from "./daemon-state";
import { badRequest, Refused, remoteError } from "./errors";
import { isRecord, rpcGroup, text, type Handling, type Transport } from "./rpc";
import type { Services } from "./services";

type SessionMethod = Extract<MethodName, `session.${string}`>;

interface SessionDeps {
  entries: ReadonlyMap<string, Entry>;
  bridges: ReadonlyMap<string, Bridge>;
  services: Pick<Services, "profiles" | "env">;
  log: (
    scope: string,
    message: string,
    extra?: Record<string, unknown>,
  ) => void;
  startSession: (
    client: Client,
    params: ParamsOf<"session.start">,
  ) => Promise<{
    sessionId: string;
    targetSeq: number;
    reply: () => ReplyOf<"session.start">;
  }>;
  flushBridge: (bridge: Bridge) => void;
  markDead: (entry: Entry, reason: string) => void;
}

/** A control's answer, as the host reads the same facts off the mirrored records. */
function outcomeOf(outcome: ControlOutcome): ToldOutcome {
  const { request: _request, response: _response, ...rest } = outcome;
  return rest;
}

const rootTurnRunning = (entry: Entry): boolean => {
  if (entry.dead) {
    return false;
  }
  try {
    const { value } = entry.session.status();
    return value.kind === "running" || value.pendingPrompt !== undefined;
  } catch {
    return false;
  }
};

/** Goal fields the host may set. Status and budget are omitted when absent. */
const goalOptions = (raw: unknown): GoalSetOptions => {
  const options = isRecord(raw) ? raw : {};
  const status =
    typeof options.status === "string" && options.status.trim() !== ""
      ? options.status.trim()
      : undefined;
  const budget = options.tokenBudget;
  const tokenBudget =
    typeof budget === "number" && Number.isInteger(budget) && budget > 0
      ? budget
      : undefined;
  return {
    objective: text(options, "objective"),
    ...(status === undefined ? {} : { status }),
    ...(tokenBudget === undefined ? {} : { tokenBudget }),
  };
};

function isAnswer(
  raw: unknown,
): raw is Parameters<NonNullable<Session["answerQuestion"]>>[1] {
  if (!isRecord(raw)) {
    return false;
  }
  if (raw.kind === "declined") {
    return raw.reason === undefined || typeof raw.reason === "string";
  }
  return (
    raw.kind === "answered" &&
    isRecord(raw.answers) &&
    Object.values(raw.answers).every(
      (item) =>
        isRecord(item) &&
        (item.text === undefined || typeof item.text === "string") &&
        (item.selected === undefined ||
          (Array.isArray(item.selected) &&
            item.selected.every((choice) => typeof choice === "string"))),
    )
  );
}

const MAX_REMEMBERED_OPS = 256;
const rememberOp = (
  entry: Entry,
  operationId: string,
  fingerprint: string,
  result: ReplyOf<"session.control">,
): void => {
  if (!entry.ops.has(operationId) && entry.ops.size >= MAX_REMEMBERED_OPS) {
    const oldest = entry.ops.keys().next().value;
    if (oldest !== undefined) {
      entry.ops.delete(oldest);
    }
  }
  entry.ops.set(operationId, { fingerprint, result });
};

/** Which of the optional members the session has. */
export const membersOf = (entry: Entry): Members => {
  const session = entry.session;
  return {
    steer: session.steer !== undefined,
    withdraw: session.withdraw !== undefined,
    stopTask: session.stopTask !== undefined,
    compact: session.compact !== undefined,
    compactControl: session.compact !== undefined,
    answerQuestion: session.answerQuestion !== undefined,
    goal: session.goal !== undefined,
    goalControl: session.goal !== undefined,
    resources: session.resources !== undefined,
    contextBreakdown: session.contextBreakdown !== undefined,
    nativeSessionFile: session.nativeSessionFile !== undefined,
    lastModelRequest: session.lastModelRequest !== undefined,
  };
};

const safe = async <T>(
  read: () => Promise<T>,
): Promise<T | { error: string }> => {
  try {
    return await read();
  } catch (error) {
    return { error: errorMessage(error) };
  }
};

const members = async (
  entry: Entry,
): Promise<
  ReplyOf<"session.members"> &
    Pick<
      ReplyOf<"session.start">,
      "sessionId" | "hostId" | "runtimeId" | "capabilities" | "placement"
    >
> => {
  const session = entry.session;
  return {
    sessionId: entry.sessionId,
    hostId: entry.hostId,
    runtimeId: entry.runtimeId,
    dead: entry.dead,
    reason: entry.reason,
    firstSeq: entry.ring.firstSeq,
    lastSeq: entry.ring.lastSeq,
    capabilities: session.capabilities,
    placement: session.placement,
    ...(session.resources === undefined
      ? {}
      : { resources: await safe(session.resources.bind(session)) }),
    ...(session.nativeSessionFile === undefined
      ? {}
      : {
          nativeSessionFile: await safe(
            session.nativeSessionFile.bind(session),
          ),
        }),
    model: session.model(),
    effort: session.effort(),
    usage: session.usage(),
    contextUsage: session.contextUsage(),
    status: session.status(),
  };
};

/** Keep attach, replay and controls on the same per-daemon maps as the socket pump. */
export function sessionHandlers(
  transport: Transport,
  deps: SessionDeps,
): Record<SessionMethod, Handling> {
  const {
    entries,
    bridges,
    services,
    log,
    startSession,
    flushBridge,
    markDead,
  } = deps;
  const requireEntry = (params: Record<string, unknown>): Entry => {
    const sessionId = text(params, "sessionId");
    const entry = entries.get(sessionId);
    if (entry === undefined) {
      throw new Refused(
        ErrorCode.unknown_session,
        `session ${sessionId} is not known here any more`,
        { earliestSeq: null },
      );
    }
    return entry;
  };

  const control = async (
    entry: Entry,
    params: ParamsOf<"session.control">,
  ): Promise<
    | { result: ReplyOf<"session.control">; targetSeq: number }
    | {
        deferred: true;
        sessionId: string;
        targetSeq: number;
        reply: () => ReplyOf<"session.control">;
      }
  > => {
    const { op } = params;
    if (typeof op !== "string" || op.length === 0)
      throw badRequest("op must be a word");
    const args = params.args ?? {};
    if (!isRecord(args)) {
      throw badRequest("args must be an object");
    }
    const operationId =
      typeof params.clientOperationId === "string"
        ? params.clientOperationId
        : undefined;
    const fingerprint =
      typeof params.payloadFingerprint === "string"
        ? params.payloadFingerprint
        : JSON.stringify({ op, args });
    if (operationId !== undefined) {
      const prior = entry.ops.get(operationId);
      if (prior !== undefined) {
        if (prior.fingerprint !== fingerprint) {
          throw new Refused(
            ErrorCode.bad_request,
            `operation ${operationId} was asked with other arguments before`,
          );
        }
        log("session", "control repeated", {
          sessionId: entry.sessionId,
          op,
          operationId,
          answered: "from the record",
        });
        return { result: prior.result, targetSeq: -1 };
      }
    }
    if (entry.dead) {
      throw new Refused(
        ErrorCode.runtime_error,
        `session ${entry.sessionId} is closed (${entry.reason ?? "no reason"})`,
      );
    }
    const session = entry.session;
    let result: ReplyOf<"session.control">;
    let targetSeq = entry.ring.lastSeq;
    switch (op) {
      case "prompt":
      case "steer":
      case "queue": {
        const member = session[op];
        if (member === undefined) {
          throw new Refused(
            ErrorCode.runtime_error,
            `this runtime cannot ${op}`,
          );
        }
        const { input, options: rawOptions } = params.args ?? {};
        const options = rawOptions ?? {};
        if (typeof input !== "string" || !isRecord(options)) {
          throw badRequest("Expected text input and an options object");
        }
        const outcome = await member.call(session, input, options);
        result = outcomeOf(outcome);
        targetSeq = outcome.response.seq;
        break;
      }
      case "withdraw":
      case "stopTask": {
        const member = session[op];
        if (member === undefined) {
          throw new Refused(
            ErrorCode.runtime_error,
            `this runtime cannot ${op}`,
          );
        }
        const outcome = await member.call(session, text(args, "value"));
        result = outcomeOf(outcome);
        targetSeq = outcome.response.seq;
        break;
      }
      case "compact": {
        // Its outcome is its own type. The records it wrote are already on the ring; the host
        // folds those, and reads `kind` here for a compaction the stream had not ended yet.
        if (session.compact === undefined) {
          throw new Refused(
            ErrorCode.runtime_error,
            "this runtime cannot compact",
          );
        }
        const outcome = await session.compact();
        const seqs = [outcome.request.seq];
        if ("response" in outcome) {
          seqs.push(outcome.response.seq);
        }
        if ("frame" in outcome) {
          seqs.push(outcome.frame.seq);
        }
        result = {
          kind: outcome.kind,
          ...("code" in outcome ? { code: outcome.code } : {}),
          ...("reason" in outcome ? { reason: outcome.reason } : {}),
        } satisfies ControlAnswers[typeof op];
        targetSeq = Math.max(...seqs);
        break;
      }
      case "goalSet":
      case "goalRead":
      case "goalClear": {
        if (session.goal === undefined) {
          throw new Refused(
            ErrorCode.runtime_error,
            "this runtime has no goals",
          );
        }
        const { goal } = session;
        const action = op === "goalRead" ? "read" : "clear";
        const outcome =
          op === "goalSet"
            ? await goal.set(goalOptions(params.args?.options))
            : await goal[action]();
        result = outcomeOf(outcome);
        targetSeq = outcome.response.seq;
        break;
      }
      case "answerQuestion": {
        // Its outcome is its own type: an answer names the response record; a decline leaves no record.
        if (session.answerQuestion === undefined) {
          throw new Refused(
            ErrorCode.runtime_error,
            "this runtime cannot answerQuestion",
          );
        }
        const answer = params.args?.answer;
        if (!isAnswer(answer)) {
          throw badRequest("Invalid answer");
        }
        const outcome = await session.answerQuestion(
          text(args, "requestId"),
          answer,
        );
        const answered = { ...outcome } satisfies ControlAnswers[typeof op];
        if (answered.kind === "rejected") {
          if (operationId !== undefined) {
            rememberOp(entry, operationId, fingerprint, answered);
          }
          return { result: answered, targetSeq: entry.ring.lastSeq };
        }
        result = answered;
        targetSeq = answered.response.seq;
        break;
      }
      case "abort": {
        const outcome = await session.abort();
        result = outcomeOf(outcome);
        targetSeq = outcome.response.seq;
        break;
      }
      case "dispose": {
        const before = session.records().length;
        const said = entry.ring.lastSeq;
        await session.dispose();
        const produced = session.records().slice(before);
        const last = produced.findLast(
          (record) =>
            record.kind === "request" &&
            record.direction === "toRuntime" &&
            record.body.kind === "dispose",
        );
        const request =
          last !== undefined && last.kind === "request" ? last : undefined;
        const response =
          request === undefined
            ? undefined
            : produced.find(
                (record) =>
                  record.kind === "response" && record.requestId === request.id,
              );
        targetSeq = produced.at(-1)?.seq ?? entry.ring.lastSeq;
        result = {
          kind: "accepted",
          seq: targetSeq,
          ...(request === undefined ? {} : { requestId: request.id }),
          ...(response === undefined ? {} : { response: response.body }),
        } satisfies ControlAnswers[typeof op];
        markDead(entry, "disposed");
        // The host asked for it: the lines its going wrote are not held for one to come and read.
        if (entry.readTo >= said) {
          entry.readTo = entry.ring.lastSeq;
        }
        break;
      }
      default: {
        // Unknown operations can still arrive from a different daemon build.
        const unknownOp: never = op;
        throw badRequest(`no control ${unknownOp}`);
      }
    }
    if (operationId !== undefined) {
      rememberOp(entry, operationId, fingerprint, result);
    }
    return {
      deferred: true,
      sessionId: entry.sessionId,
      targetSeq,
      reply: () => result,
    };
  };

  return rpcGroup<SessionMethod>(transport, {
    "session.start": async ({ client, params, after }) => {
      const opened = await startSession(client, params);
      after(opened.reply(), opened.sessionId, opened.targetSeq);
    },
    "session.attach": ({ client, params, after }) => {
      const sessionId = text(params, "sessionId");
      const afterSeq = params.afterSeq;
      // What is asked is checked before what it asks of: a malformed attach is nobody's.
      if (!Number.isInteger(afterSeq) || afterSeq < -1) {
        throw badRequest(
          `afterSeq must be an integer of at least -1, not ${String(params.afterSeq)}`,
        );
      }
      const entry = entries.get(sessionId);
      if (entry === undefined) {
        throw new Refused(
          ErrorCode.unknown_session,
          `session ${sessionId} is not known here`,
          { sessionId, afterSeq, earliestSeq: null },
        );
      }
      if (afterSeq > entry.ring.lastSeq) {
        throw badRequest(
          `the host has records past the end (${afterSeq} > ${entry.ring.lastSeq})`,
        );
      }
      if (!entry.ring.has(afterSeq)) {
        log("session", "gap", {
          sessionId,
          afterSeq,
          earliestSeq: entry.ring.firstSeq,
          lastSeq: entry.ring.lastSeq,
        });
        throw new Refused(
          ErrorCode.gap,
          `records ${afterSeq + 1}..${entry.ring.firstSeq - 1} of session ${sessionId} are no longer kept`,
          {
            sessionId,
            afterSeq,
            earliestSeq: entry.ring.firstSeq,
            lastSeq: entry.ring.lastSeq,
          },
        );
      }
      // The session's bridges speak over the newest connection that attached to it.
      const claimBridges = params.claimBridges === true;
      let tookOver = 0;
      const ownedBridges: Bridge[] = [];
      for (const bridge of bridges.values()) {
        if (bridge.hostId !== entry.hostId) {
          continue;
        }
        bridge.owner?.bridges.delete(bridge.bridgeId);
        bridge.owner = client;
        bridge.claimed = !claimBridges;
        client.bridges.add(bridge.bridgeId);
        ownedBridges.push(bridge);
        tookOver += 1;
      }
      entry.gaps.delete(client);
      client.attached.set(sessionId, afterSeq);
      if (afterSeq > entry.readTo) {
        entry.readTo = afterSeq;
      }
      const toSeq = entry.ring.lastSeq;
      const replayed = toSeq - afterSeq;
      log("session", "attached", {
        sessionId,
        hostId: entry.hostId,
        afterSeq,
        lastSeq: toSeq,
        replayed,
        dead: entry.dead,
        client: client.id,
        bridgesTakenOver: tookOver,
      });
      after(
        {
          sessionId,
          hostId: entry.hostId,
          runtimeId: entry.runtimeId,
          ...(entry.ring.firstSeq > 0
            ? { nativeWorkPrefix: entry.work.before(entry.ring.firstSeq) }
            : {}),
          additionalDirectories: entry.additionalDirectories,
          rustSignature: entry.rustSignature,
          ...(entry.profileId === null ? {} : { profileId: entry.profileId }),
          fromSeq: afterSeq,
          toSeq,
          replayed,
          dead: entry.dead,
          reason: entry.reason,
          running: rootTurnRunning(entry),
          capabilities: entry.session.capabilities,
          placement: entry.session.placement,
          // Which of the optional members it has, as the start said: a host that takes the
          // session up again (after its own restart) derives its face from this.
          members: membersOf(entry),
          // The host's tools the session was opened with, by bridge: a host that takes the
          // session up again serves them from its new self, or the CLI's calls go unanswered.
          bridges: [...bridges.values()]
            .filter((bridge) => bridge.hostId === entry.hostId)
            .map((bridge) => ({
              bridgeId: bridge.bridgeId,
              name: bridge.name,
            })),
          ...(entry.pendingRequests.size > 0
            ? { pendingRequests: [...entry.pendingRequests.values()] }
            : {}),
        },
        sessionId,
        toSeq,
      );
      if (!claimBridges) {
        for (const bridge of ownedBridges) {
          flushBridge(bridge);
        }
      }
    },
    "session.control": async ({ client, params, reply, after }) => {
      const entry = requireEntry(params);
      const gap = entry.gaps.get(client);
      if (gap) {
        throw new Refused(gap.code, gap.message, gap.data);
      }
      const outcome = await control(entry, params);
      if ("deferred" in outcome) {
        const targetSeq = outcome.targetSeq;
        after(outcome.reply(), outcome.sessionId, targetSeq);
      } else {
        reply(outcome.result);
      }
    },
    "session.nativeUsage": async ({ params, reply }) => {
      const root = text(params, "sessionId");
      const entry = entries.get(root);
      const profileId =
        entry?.profileId ??
        (typeof params.profileId === "string" &&
        isValidProfileId(params.profileId)
          ? params.profileId
          : null);
      const codexHome =
        profileId !== null
          ? await services.profiles.existingHome("codex", profileId)
          : undefined;
      reply(
        await nativeUsage(
          entry?.runtimeId ?? "codex",
          root,
          entry?.session,
          codexHome ??
            (services.env.CODEX_HOME === ""
              ? undefined
              : services.env.CODEX_HOME),
        ),
      );
    },
    "session.members": async ({ params, reply }) => {
      reply(await members(requireEntry(params)));
    },
    "session.contextBreakdown": async ({ params, reply }) => {
      const entry = requireEntry(params);
      if (entry.session.contextBreakdown === undefined) {
        reply({ breakdown: null });
        return;
      }
      try {
        const breakdown = await entry.session.contextBreakdown();
        reply({ breakdown });
      } catch (error) {
        const shaped = remoteError(error);
        throw new Refused(shaped.code, shaped.message, shaped.data);
      }
    },
    "session.records": ({ params, reply }) => {
      // The daemon's own copy of the stream, for the host to compare its mirror against.
      const entry = requireEntry(params);
      reply({
        sessionId: entry.sessionId,
        records: entry.ring.all(),
      });
    },
  });
}
