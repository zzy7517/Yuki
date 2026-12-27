import type { McpArgs, McpServerView } from "@yuki/client-contracts";
import {
  addOf,
  type Draft,
  draftOfLaunch,
  jsonOf,
  keeping,
  type KeyValue,
  type Launch,
  launchOf,
  nameOk,
  problemOf,
  suggestName,
} from "./model";

const untouched = (draft: Draft): boolean =>
  draft.name === "" &&
  draft.command === "" &&
  draft.url === "" &&
  draft.args === "" &&
  [...draft.env, ...draft.headers].every(
    (row) => row.name === "" && row.value === "",
  );

export type ServerEditProblem =
  | "name"
  | "taken"
  | "command"
  | "url"
  | "json"
  | "required";

export const missingValue = (draft: Draft): KeyValue | undefined =>
  [...draft.env, ...draft.headers].find(
    (row) =>
      row.required === true &&
      !row.saved &&
      row.name.trim() !== "" &&
      row.value.trim() === "",
  );

type Existing = Pick<McpServerView, "id" | "envNames" | "headerNames">;
type ServerWrite =
  | { action: "add"; args: McpArgs["add"] }
  | { action: "update"; args: McpArgs["update"] };

export function editorJson(draft: Draft, existing?: Existing): string {
  return !existing && untouched(draft) ? "" : jsonOf(draft);
}

/** JSON only describes the launch. Retain the form's catalog settings across mode switches. */
export function formFromLaunch(
  before: Draft,
  launch: Launch,
  existing?: Existing,
): Draft {
  const { direct, enabled, agents, about } = before;
  return {
    ...keeping(draftOfLaunch(launch), existing),
    direct,
    enabled,
    agents,
    about,
  };
}

function launchName(server: Launch): string {
  return (
    server.name.trim() ||
    suggestName(
      server.transport === "stdio"
        ? [server.command ?? "", ...server.args].join(" ")
        : (server.url ?? ""),
    )
  );
}

/** Validate the whole batch before writing. Editing JSON replaces just the first server's launch. */
export function serverWrites(
  draft: Draft,
  taken: readonly string[],
  existing: Existing | undefined,
  imports?: readonly Launch[],
): ServerWrite[] | ServerEditProblem {
  if (imports === undefined) {
    const problem = problemOf(draft);
    if (problem) {
      return problem;
    }
    if (taken.includes(draft.name.trim())) {
      return "taken";
    }
    if (missingValue(draft)) {
      return "required";
    }
    const args = addOf(draft);
    return existing
      ? [{ action: "update", args: { id: existing.id, ...args } }]
      : [{ action: "add", args }];
  }

  if (imports.length === 0) {
    return "json";
  }
  const names = imports.map(launchName);
  if (names.some((name) => !nameOk(name))) {
    return "name";
  }
  const reserved = new Set(taken);
  for (const name of names) {
    if (reserved.has(name)) {
      return "taken";
    }
    reserved.add(name);
  }

  return imports.map((server, index): ServerWrite => {
    const name = names[index]!;
    const imported = draftOfLaunch(server);
    if (!existing || index !== 0) {
      return { action: "add", args: { ...addOf(imported), name } };
    }
    const launch = launchOf(keeping(imported, existing));
    return {
      action: "update",
      args: {
        id: existing.id,
        name,
        ...launch,
        // Missing keys remove saved values. Explicit blanks keep the corresponding secrets.
        ...(launch.transport === "stdio"
          ? { env: launch.env ?? {}, direct: draft.direct }
          : { headers: launch.headers ?? {} }),
      },
    };
  });
}
