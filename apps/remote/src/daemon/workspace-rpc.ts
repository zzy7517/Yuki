import { isRecord, isList, isStringArray } from "@yuki/json";
import type { MethodName, ParamsOf } from "@yuki/remote-protocol";
import { badRequest } from "./errors";
import { rpcGroup, text, type Handling } from "./rpc";
import type { Services } from "./services";
import type { Delivery } from "./session-delivery";

type WorkspaceMethod = Extract<
  MethodName,
  | `places.${string}`
  | `project.${string}`
  | `repos.${string}`
  | `git.${string}`
  | `workspace.${string}`
  | `artifact.${string}`
>;

const pullRequestBinding = (
  params: Record<string, unknown>,
): {
  remoteName?: string;
  canonicalKey?: string;
  root: string;
  scope: string;
} => ({
  root: text(params, "root"),
  scope: text(params, "scope"),
  ...(params.canonicalKey === undefined
    ? {}
    : { canonicalKey: text(params, "canonicalKey") }),
  ...(params.remoteName === undefined
    ? {}
    : { remoteName: text(params, "remoteName") }),
});

const comparisonOptions = (
  params: Record<string, unknown>,
): ParamsOf<"workspace.status"> => ({
  root: text(params, "root"),
  scope: text(params, "scope"),
  ...(params.remoteName === undefined
    ? {}
    : { remoteName: text(params, "remoteName") }),
  ...(params.base === undefined
    ? {}
    : { base: typeof params.base === "string" ? params.base : null }),
  ...(params.defaultBranch === undefined
    ? {}
    : {
        defaultBranch:
          typeof params.defaultBranch === "string"
            ? params.defaultBranch
            : null,
      }),
  ...(params.explicitBase === true ? { explicitBase: true } : {}),
  ...(typeof params.taskBranchPrefix === "string"
    ? { taskBranchPrefix: params.taskBranchPrefix }
    : {}),
  ...(params.savedComparison === undefined
    ? {}
    : {
        savedComparison:
          typeof params.savedComparison === "string"
            ? params.savedComparison
            : null,
      }),
});

export function workspaceHandlers(
  transport: Delivery,
  services: Services,
): Record<WorkspaceMethod, Handling> {
  const { notify } = transport;
  return rpcGroup<WorkspaceMethod>(transport, {
    "places.serve": async ({ client, reply, params }) => {
      const callId = text(params, "callId");
      client.places.add(callId);
      try {
        const result = await services.places(callId, params.op, {
          emit: (event) => {
            notify(client, "places.event", { callId, event });
          },
        });
        reply(result);
      } finally {
        client.places.delete(callId);
      }
    },
    "places.cancel": ({ reply, params }) => {
      reply({
        cancelled: services.cancelPlace(text(params, "callId")),
      });
    },
    "project.workspace": async ({ reply, params }) => {
      reply(
        await services.projectWorkspace(
          text(params, "projectId"),
          params.directories,
        ),
      );
    },
    "repos.scan": async ({ reply, params }) => {
      reply(await services.reposScan(params.path));
    },
    "repos.root": async ({ reply, params }) => {
      reply(await services.reposRoot(params.path));
    },
    "git.run": async ({ reply, params }) => {
      const args = params.args;
      if (!isStringArray(args)) {
        throw badRequest("git arguments must be strings");
      }
      reply(
        await services.git({
          args,
          cwd: text(params, "cwd"),
          ...(params.limitMs === undefined ? {} : { limitMs: params.limitMs }),
        }),
      );
    },
    "workspace.status": async ({ reply, params }) => {
      reply(
        await services.workspaceStatus({
          ...comparisonOptions({ ...params }),
          ...(params.refreshRemote === true ? { refreshRemote: true } : {}),
        }),
      );
    },
    "workspace.diff": async ({ reply, params }) => {
      const input = { ...params };
      reply(
        await services.workspaceDiff({
          ...comparisonOptions(input),
          path: text(input, "path"),
          ...(typeof params.from === "string" ? { from: params.from } : {}),
          ...(typeof params.committed === "string"
            ? { committed: params.committed }
            : {}),
        }),
      );
    },
    "workspace.diffBatch": async ({ reply, params }) => {
      const rawItems = isList(params.items) ? params.items : [];
      const items = rawItems.flatMap((one) => {
        if (!isRecord(one)) {
          return [];
        }
        const record = one;
        if (typeof record.path !== "string") {
          return [];
        }
        return [
          {
            path: record.path,
            ...(typeof record.from === "string" || record.from === null
              ? { from: record.from }
              : {}),
          },
        ];
      });
      reply(
        await services.workspaceDiffBatch({
          ...comparisonOptions({ ...params }),
          items,
          ...(typeof params.committed === "string"
            ? { committed: params.committed }
            : {}),
        }),
      );
    },
    "workspace.pullRequest": async ({ reply, params }) => {
      const input = { ...params };
      reply(
        await services.workspacePullRequest({
          ...pullRequestBinding(input),
          ...(input.linkedUrl === undefined
            ? {}
            : { linkedUrl: text(input, "linkedUrl") }),
          ...(params.branch === undefined
            ? {}
            : {
                branch:
                  typeof params.branch === "string" ? params.branch : null,
              }),
        }),
      );
    },
    "workspace.pullRequestDiff": async ({ reply, params }) => {
      const input = { ...params };
      reply(
        await services.workspacePullRequestDiff({
          root: text(input, "root"),
          url: text(input, "url"),
        }),
      );
    },
    "workspace.pullRequestDetails": async ({ reply, params }) => {
      const input = { ...params };
      reply(
        await services.workspacePullRequestDetails({
          ...pullRequestBinding(input),
          branch: text(input, "branch"),
          ...(input.delivery === true ? { delivery: true } : {}),
        }),
      );
    },
    "artifact.pullChunk": async ({ reply, params }) => {
      const rawStat = params.expectedStat;

      const expectedStat =
        isRecord(rawStat) &&
        typeof rawStat.dev === "string" &&
        typeof rawStat.ino === "string" &&
        typeof rawStat.size === "number" &&
        typeof rawStat.ctimeNs === "string"
          ? {
              dev: rawStat.dev,
              ino: rawStat.ino,
              size: rawStat.size,
              ctimeNs: rawStat.ctimeNs,
            }
          : undefined;
      reply(
        await services.artifactPullChunk({
          root: text(params, "root"),
          path: text(params, "path"),
          ...(typeof params.offset === "number"
            ? { offset: params.offset }
            : {}),
          ...(typeof params.limit === "number" ? { limit: params.limit } : {}),
          ...(expectedStat === undefined ? {} : { expectedStat }),
        }),
      );
    },
    "artifact.writeWorkspace": async ({ reply, params }) => {
      reply(
        await services.artifactWriteWorkspace({
          root: text(params, "root"),
          path: text(params, "path"),
          dataBase64: text(params, "dataBase64"),
          ...(params.overwrite === true ? { overwrite: true } : {}),
        }),
      );
    },
  });
}
