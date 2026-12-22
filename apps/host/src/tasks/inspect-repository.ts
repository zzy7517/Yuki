import type { HostTool } from "@botiverse/oar/mcp";
import { validWorkspacePath } from "@yuki/reposcan/workspace-file";
import type { MachineOf } from "../machine-work";
import type { ProjectRecord } from "../projects";
import type { TaskBoard } from "./board";

const operations = [
  "files",
  "read",
  "search",
  "status",
  "log",
  "diff",
  "staged",
];
const fields = ["operation", "project", "directory", "task", "path", "query"];

function gitArguments(operation: string, query?: string): string[] {
  switch (operation) {
    case "search":
      // Index-based grep can follow an intermediate symlink when a tracked
      // directory was replaced. Walk the actual working tree instead.
      return [
        "grep",
        "--no-index",
        "--exclude-standard",
        "-n",
        "-I",
        "-F",
        "--no-textconv",
        "-e",
        query!,
      ];
    case "status":
      return ["status", "--short", "--branch", "--ignore-submodules=all"];
    case "log":
      return ["log", "-30", "--oneline", "--no-show-signature", "--no-patch"];
    case "diff":
    case "staged":
      return [
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--ignore-submodules=all",
        ...(operation === "staged" ? ["--cached"] : []),
      ];
    default:
      throw new Error("Unsupported repository operation");
  }
}

// No free-form flags, revisions, pathspecs or shell. All roots come from the
// host's bindings, including when the checkout is on a different machine.
export function inspectRepository(
  machineOf: MachineOf,
  board: Pick<TaskBoard, "find" | "detail">,
  resolve: (name?: string) => ProjectRecord,
): HostTool {
  return {
    name: "inspect_repository",
    description:
      "Leader read-only inspection. Specify project from the global door, optionally a directory path (or id) and task number for its checkout. files lists paths, read needs a relative path, search needs a literal query (non-ignored files). Git status, log, diff (unstaged) and staged take no other arguments.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["operation"],
      properties: {
        ...Object.fromEntries(fields.map((key) => [key, { type: "string" }])),
        operation: { type: "string", enum: operations },
      },
    },
    async handler(input) {
      try {
        for (const [key, value] of Object.entries(input)) {
          if (
            !fields.includes(key) ||
            typeof value !== "string" ||
            !value ||
            value.includes("\0")
          )
            throw new Error("Invalid repository argument");
        }
        const { operation, project, directory, task, path, query } =
          input as Record<string, string>;
        if (
          !operation ||
          !operations.includes(operation) ||
          (operation === "read") !== !!path ||
          (operation === "search") !== !!query ||
          (query && (query.length > 256 || /[\r\n]/.test(query))) ||
          (path && !validWorkspacePath(path))
        )
          throw new Error("Invalid repository operation, path or query");
        const holder = resolve(project);
        const allDirs =
          holder.mode === "git"
            ? holder.checkouts.map((c) => c.directory)
            : holder.directories;
        let root: string | undefined;
        let targetMachineId: string | null = holder.machineId;
        const matchedDirectory = directory
          ? allDirs.find(
              (one) => one.id === directory || one.path === directory,
            )
          : undefined;
        if (task) {
          const record = board.find(task);
          if (!record || record.projectId !== holder.id)
            throw new Error("Task outside this project");
          const places = board.detail(record.id)?.workspaces;
          const place = directory
            ? places?.find(
                (one) =>
                  one.directoryId === (matchedDirectory?.id ?? directory),
              )
            : places?.[0];
          const bound = allDirs.find((one) => one.id === place?.directoryId);
          if (bound && place?.projectId === holder.id) {
            root =
              place.mode === "local" ? bound.path : (place.path ?? undefined);
            targetMachineId = bound.machineId;
          }
        } else {
          const picked = directory
            ? matchedDirectory
            : (holder.primary ?? allDirs[0]);
          if (picked) {
            root = picked.path;
            targetMachineId = picked.machineId;
          }
        }
        if (!root || !targetMachineId) throw new Error("No matching workspace");
        const machine = machineOf(targetMachineId);
        const binding = { op: "workspace" as const, root, scope: holder.id };
        if (!machine.workspace)
          throw new Error("Confined workspace inspection unavailable");
        const check = await machine.workspace(binding);
        if (!("root" in check))
          throw new Error("Confined workspace inspection unavailable");
        let text: string;
        if (path) {
          const result = await machine.workspace({ ...binding, path });
          if (!("file" in result) || result.file.kind !== "text")
            throw new Error("No readable text file at that path");
          text =
            result.file.lines.join("\n") +
            (result.file.truncated ? "\n[truncated]" : "");
        } else if (operation === "files") {
          const list = await machine.files(root, 5000, true);
          text =
            list.files.join("\n") + (list.truncated ? "\n[truncated]" : "");
        } else {
          if (!check.git && operation !== "search")
            throw new Error("Workspace is not a Git checkout");
          const result = await machine.git(
            [
              "--no-pager",
              "--no-optional-locks",
              "-c",
              "core.fsmonitor=false",
              ...gitArguments(operation, query),
              "--",
              ".",
            ],
            root,
            "inspect repository",
          );
          if (!result.ok && !(query && result.said.endsWith("(exit 1)")))
            throw new Error(result.said);
          text = result.ok ? result.stdout : "No matches";
        }
        return text.length > 48000
          ? text.slice(0, 48000) + "\n[truncated]"
          : text || "(empty)";
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: error instanceof Error ? error.message : String(error),
            },
          ],
        };
      }
    },
  };
}
