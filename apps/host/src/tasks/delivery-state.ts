import {
  deliveryActions,
  deliveryMergeMethods,
  type WorkspacePullRequestView,
} from "@yuki/client-contracts";
import { isRecord, parseJson, isOneOf } from "@yuki/json";
import {
  rowOf,
  sqlLiteral,
  sqlText,
  sqlNullableNumber,
  sqlNullableText,
  type Row,
} from "@yuki/host-core/store";

// Read only the saved authorization. The enclosing workspace owns its identity.
const grant = rowOf({
  taskId: sqlText,
  directoryId: sqlText,
  branch: sqlText,
  id: sqlText,
  binding: sqlText,
  base: sqlText,
  head: sqlText,
  pr: (value): value is WorkspacePullRequestView | null =>
    value === null ||
    (isRecord(value) &&
      typeof value.url === "string" &&
      typeof value.number === "number" &&
      isOneOf(value.state, ["open", "draft", "merged", "closed"])),
  action: sqlLiteral(...deliveryActions),
  mergeMethod: sqlLiteral(...deliveryMergeMethods, null),
  // null means this repair was never authorized.
  fixes: sqlNullableNumber,
  conflicts: sqlNullableNumber,
  notifiedHead: sqlNullableText,
  phase: sqlLiteral("checking", "paused", "ready", "closed", "merged"),
  reason: sqlLiteral(
    "changed",
    "failed",
    "limit",
    "approval",
    "noProgress",
    "dirty",
    "unavailable",
    "conflict",
    "ci",
    "draft",
    null,
  ),
  runId: sqlText,
  step: sqlLiteral(
    "create",
    "draft",
    "push",
    "fix",
    "resolve",
    "merge",
    "notify",
    null,
  ),
  snapshot: sqlNullableText,
});

export type Grant = ReturnType<typeof grant>;
export type Step = NonNullable<Grant["step"]>;
export const select =
  "SELECT task_id, directory_id, delivery FROM task_workspace WHERE delivery IS NOT NULL";
export const active = `${select} AND delivery->>'phase' = 'checking'`;

export function readGrant(row: Row): Grant {
  const state = sqlText(row.delivery) && parseJson(row.delivery);
  if (!isRecord(state)) {
    throw new TypeError("Invalid delivery state");
  }
  return grant({
    ...state,
    taskId: row.task_id,
    directoryId: row.directory_id,
  });
}
