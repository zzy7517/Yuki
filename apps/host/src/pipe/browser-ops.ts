/**
 * Wire operation registrations for the embedded browser (`taskWorkspace.browser*` and
 * `browserHost.*`). Every untrusted wire payload is strictly validated once via
 * `@yuki/client-contracts`'s shared `browser-parse.ts` before entering `TaskBrowsers`.
 *
 * Ordering guarantees:
 * - `browserAttach` and `browserInput` stay ordered on the connection so `browserAttach`
 *   never overtakes `subscribe` (prevents first-frame deadlock) and `mouseUp` / `Enter`
 *   never overtake `mouseDown` / `paste`.
 * - `browserFrameAck` and read/control/host ops stay `unordered: true` so frame acks never
 *   queue behind slow workspace or session calls.
 */
import {
  isValidLoopbackPort,
  parseBrowserBackendMode,
  parseBrowserControlAction,
  parseBrowserHostCommandResult,
  parseBrowserHostRegisterArgs,
  parseBrowserInputEvent,
  parseBrowserNavigateAction,
  parseBrowserProfileSpec,
  parseBrowserProtocolError,
  parseBrowserViewport,
  parseWorkspaceBrowserEvent,
  type BrowserHostArgs,
  type BrowserHostResults,
  type BrowserParseResult,
  type TaskWorkspaceResults,
} from "@yuki/client-contracts";
import type { TaskBrowsers } from "../tasks/browser";
import type { Owner } from "../tasks/task-workspace";
import { browserOp, Refusal, type Args } from "../wire";
import type { Wire } from "./wire-service";

function unwrap<T>(parsed: BrowserParseResult<T>): T {
  if (!parsed.ok) {
    throw new Refusal("bad_request", parsed.error);
  }
  return parsed.value;
}

function readWorkspaceOwner(
  args: Args<{ taskId?: string; conversationId?: string }>,
): Owner {
  const taskId = args.optionalString("taskId");
  const conversationId = args.optionalString("conversationId");
  if (taskId !== undefined && conversationId !== undefined) {
    throw new Refusal(
      "bad_request",
      "Specify either taskId or conversationId, not both",
    );
  }
  if (taskId !== undefined && taskId.trim() !== "") {
    return taskId;
  }
  if (conversationId !== undefined && conversationId.trim() !== "") {
    return { conversationId };
  }
  throw new Refusal("bad_request", "Specify taskId or conversationId");
}

function readDirectoryId(
  args: Args<{ directoryId?: string; projectId?: string }>,
): string | undefined {
  return args.optionalString("directoryId") ?? args.optionalString("projectId");
}

function parseClientReply(
  args: Args<BrowserHostArgs["reply"]>,
): BrowserHostArgs["reply"] {
  const kind = args.string("kind");
  const nodeId = args.string("nodeId");
  if (kind === "result") {
    const commandId = args.string("commandId");
    const ok = args.optionalBoolean("ok");
    if (ok === true) {
      const result = unwrap(parseBrowserHostCommandResult(args.raw("result")));
      return { kind: "result", nodeId, commandId, ok: true, result };
    }
    if (ok === false) {
      const error = unwrap(parseBrowserProtocolError(args.raw("error")));
      return { kind: "result", nodeId, commandId, ok: false, error };
    }
    throw new Refusal(
      "bad_request",
      "browserHost.reply result requires ok boolean",
    );
  }
  if (kind === "event") {
    const event = unwrap(
      parseWorkspaceBrowserEvent(args.raw("event"), { allowAttachment: false }),
    );
    return { kind: "event", nodeId, event };
  }
  throw new Refusal(
    "bad_request",
    'browserHost.reply kind must be "result" or "event"',
  );
}

/**
 * Register all `taskWorkspace.browser*` ops and 3 `browserHost.*` ops onto `wire`,
 * advertising them in `hello.ops` for client capability gating (`host.can("taskWorkspace.browserOpen")`).
 */
export function registerBrowserOps(
  wire: Wire,
  browsers: TaskBrowsers,
): () => void {
  const offs: Array<() => void> = [];
  const unregister = () => {
    for (const off of offs.splice(0).reverse()) off();
  };
  try {
    offs.push(
      browserOp(
        wire,
        "taskWorkspace",
        "browserNodes",
        async (args): Promise<TaskWorkspaceResults["browserNodes"]> => {
          const res = await browsers.nodes(
            readWorkspaceOwner(args),
            readDirectoryId(args),
            args.optionalBoolean("refresh") === true,
          );
          return res;
        },
        { unordered: true },
      ),
    );
    offs.push(
      browserOp(
        wire,
        "taskWorkspace",
        "browserList",
        async (args): Promise<TaskWorkspaceResults["browserList"]> => {
          const res = await browsers.list(
            readWorkspaceOwner(args),
            readDirectoryId(args),
          );
          return res;
        },
        { unordered: true },
      ),
    );
    offs.push(
      browserOp(
        wire,
        "taskWorkspace",
        "browserOpen",
        async (args): Promise<TaskWorkspaceResults["browserOpen"]> => {
          const url = args.optionalString("url");
          const node = args.optionalString("node");
          const rawMode = args.raw("mode");
          const mode =
            rawMode === undefined
              ? undefined
              : unwrap(parseBrowserBackendMode(rawMode));
          const attachPort = args.optionalInteger("attachPort");
          if (attachPort !== undefined && !isValidLoopbackPort(attachPort)) {
            throw new Refusal(
              "bad_request",
              `Invalid loopback attach port: ${String(attachPort)}`,
            );
          }
          const rawProfile = args.raw("profile");
          const profile =
            rawProfile === undefined
              ? undefined
              : unwrap(parseBrowserProfileSpec(rawProfile));
          const rawViewport = args.raw("viewport");
          const viewport =
            rawViewport === undefined
              ? undefined
              : unwrap(parseBrowserViewport(rawViewport));
          const res = await browsers.open(
            readWorkspaceOwner(args),
            readDirectoryId(args),
            {
              ...(url !== undefined ? { url } : {}),
              ...(node !== undefined ? { node } : {}),
              ...(mode !== undefined ? { mode } : {}),
              ...(attachPort !== undefined ? { attachPort } : {}),
              ...(profile !== undefined ? { profile } : {}),
              ...(viewport !== undefined ? { viewport } : {}),
            },
          );
          return res;
        },
        { unordered: true },
      ),
    );
    offs.push(
      browserOp(
        wire,
        "taskWorkspace",
        "browserClose",
        async (args): Promise<TaskWorkspaceResults["browserClose"]> => {
          const res = await browsers.close(
            readWorkspaceOwner(args),
            readDirectoryId(args),
            args.string("browserId"),
            "user_closed",
          );
          return res;
        },
        { unordered: true },
      ),
      // Ordered (not `unordered: true`) so `subscribe` always completes before `browserAttach`
      // emits frame seq=1 on the same connection.
      browserOp(
        wire,
        "taskWorkspace",
        "browserAttach",
        async (
          args,
          context,
        ): Promise<TaskWorkspaceResults["browserAttach"]> => {
          const quality = args.optionalInteger("quality");
          if (quality !== undefined && (quality < 1 || quality > 100)) {
            throw new Refusal(
              "bad_request",
              "quality must be between 1 and 100",
            );
          }
          const viewport = unwrap(parseBrowserViewport(args.raw("viewport")));
          const res = await browsers.attach(
            readWorkspaceOwner(args),
            readDirectoryId(args),
            {
              browserId: args.string("browserId"),
              viewerId: args.string("viewerId"),
              viewport,
              ...(quality !== undefined ? { quality } : {}),
              ...(context.socketId !== undefined
                ? { socketId: context.socketId }
                : {}),
            },
          );
          return res;
        },
      ),
    );
    offs.push(
      browserOp(
        wire,
        "taskWorkspace",
        "browserDetach",
        async (args): Promise<TaskWorkspaceResults["browserDetach"]> => {
          const res = await browsers.detach(
            readWorkspaceOwner(args),
            readDirectoryId(args),
            args.string("browserId"),
            args.string("viewerId"),
          );
          return res;
        },
        { unordered: true },
      ),
    );
    offs.push(
      browserOp(
        wire,
        "taskWorkspace",
        "browserFrameAck",
        async (args): Promise<TaskWorkspaceResults["browserFrameAck"]> => {
          const res = await browsers.frameAck(
            readWorkspaceOwner(args),
            readDirectoryId(args),
            args.string("browserId"),
            args.string("viewerId"),
            args.integer("seq"),
          );
          return res;
        },
        { unordered: true },
      ),
    );
    offs.push(
      browserOp(
        wire,
        "taskWorkspace",
        "browserNavigate",
        async (args): Promise<TaskWorkspaceResults["browserNavigate"]> => {
          const action = unwrap(parseBrowserNavigateAction(args.raw("action")));
          const res = await browsers.navigate(
            readWorkspaceOwner(args),
            readDirectoryId(args),
            args.string("browserId"),
            action,
          );
          return res;
        },
        { unordered: true },
      ),
      // Ordered so `mouseUp` never overtakes `mouseDown`+takeover and `Enter` never overtakes `paste`.
      browserOp(
        wire,
        "taskWorkspace",
        "browserInput",
        async (args): Promise<TaskWorkspaceResults["browserInput"]> => {
          const event = unwrap(parseBrowserInputEvent(args.raw("event")));
          const res = await browsers.input(
            readWorkspaceOwner(args),
            readDirectoryId(args),
            args.string("browserId"),
            event,
          );
          return res;
        },
      ),
    );
    offs.push(
      browserOp(
        wire,
        "taskWorkspace",
        "browserConsole",
        async (args): Promise<TaskWorkspaceResults["browserConsole"]> => {
          const result = await browsers.executeCommand(
            readWorkspaceOwner(args),
            readDirectoryId(args),
            args.string("browserId"),
            { kind: "console", level: "error", limit: 20 },
            { actor: "human" },
          );
          if (result.kind !== "console")
            throw new Refusal("runtime_error", "Invalid browser console reply");
          return { entries: result.entries };
        },
        { unordered: true },
      ),
    );
    offs.push(
      browserOp(
        wire,
        "taskWorkspace",
        "browserControl",
        async (args): Promise<TaskWorkspaceResults["browserControl"]> => {
          const action = unwrap(parseBrowserControlAction(args.raw("action")));
          const res = await browsers.control(
            readWorkspaceOwner(args),
            readDirectoryId(args),
            args.string("browserId"),
            action,
          );
          return res;
        },
        { unordered: true },
      ),
    );
    offs.push(
      browserOp(
        wire,
        "browserHost",
        "register",
        (args, context): BrowserHostResults["register"] => {
          const registration = unwrap(
            parseBrowserHostRegisterArgs({
              nodeId: args.raw("nodeId"),
              label: args.raw("label"),
              platform: args.raw("platform"),
              arch: args.raw("arch"),
              defaultMode: args.raw("defaultMode"),
              supportedModes: args.raw("supportedModes"),
              browserVersion: args.raw("browserVersion"),
              capabilities: args.raw("capabilities"),
              diagnostics: args.raw("diagnostics"),
            }),
          );
          return browsers.registerClientHost(registration, context.socketId);
        },
        { unordered: true },
      ),
    );
    offs.push(
      browserOp(
        wire,
        "browserHost",
        "unregister",
        (args, context): BrowserHostResults["unregister"] =>
          browsers.unregisterClientHost(
            args.string("nodeId"),
            context.socketId,
          ),
        { unordered: true },
      ),
    );
    offs.push(
      browserOp(
        wire,
        "browserHost",
        "reply",
        (args, context): BrowserHostResults["reply"] =>
          browsers.handleClientHostReply(
            parseClientReply(args),
            context.socketId,
          ),
        { unordered: true },
      ),
    );
    return unregister;
  } catch (error) {
    unregister();
    throw error;
  }
}
