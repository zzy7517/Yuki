import { MAX_PROJECT_DESCRIPTION } from "@yuki/client-contracts";
import { WireError } from "@yuki/client-contracts/wire";
import { uiText } from "../../i18n";
import { problemText } from "../../services/problem-text";
import { failureText, placeFailure } from "./place-errors";

/** Why adding or changing a project was refused, in the user's words: the sentence, and what the machine said underneath it. */
export interface ProjectFailure {
  text: string;
  detail?: string;
}

/**
 * A refusal of `projects.add`, `projects.createFresh` or `projects.update`. The host's own
 * sentences are English; by the code it sends, each is said in the interface's language, and a
 * path's own refusals are the places' words. What has no code of its own is the host's sentence.
 */
export function projectFailure(problem: unknown): ProjectFailure {
  const refused = problem instanceof WireError ? problem.problem : undefined;
  const code = refused?.code;
  const params = refused?.params ?? {};
  const name = typeof params.name === "string" ? params.name : "";
  /** How long a description may be, as the host says; its known limit when it does not. */
  const max =
    typeof params.max === "number" ? params.max : MAX_PROJECT_DESCRIPTION;
  const detail = typeof params.detail === "string" ? params.detail : undefined;
  const withDetail = (text: string): ProjectFailure =>
    detail === undefined ? { text } : { text, detail };
  switch (code) {
    case "directory_in_use":
      return {
        text: uiText("directoryInUse", {
          conversations: Number(params.conversations ?? 0),
          tasks: Number(params.tasks ?? 0),
        }),
      };
    case "unknown_directory":
    case "directory_not_in_project":
    case "directories_incomplete":
    case "directory_not_in_conversation":
      return { text: uiText("directoryChanged") };
    case "directory_other_machine":
      return { text: uiText("directoryMachine") };
    case "project_has_no_directory":
      return { text: uiText("needProjectDirectory") };
    case "name_required":
      return { text: uiText("projectNameRequired") };
    case "name_invalid":
      return { text: uiText("projectNameInvalid") };
    case "target_not_empty":
      return { text: uiText("projectTargetNotEmpty", { name }) };
    case "git_identity_missing":
      return { text: uiText("projectGitIdentity") };
    case "git_init_failed":
      return withDetail(uiText("projectGitInitFailed"));
    case "initial_commit_failed":
      return withDetail(uiText("projectCommitFailed"));
    case "create_directory_failed":
      return withDetail(uiText("projectDirectoryFailed"));
    case "target_inaccessible":
      return withDetail(uiText("projectTargetUnreadable"));
    case "description_too_long":
      return { text: uiText("projectDescriptionTooLong", { max }) };
    case "project_not_archived":
      return { text: uiText("projectNotArchived") };
    case "not_your_home":
      return { text: uiText("projectHomeProtected") };
    case "project_in_use":
      return { text: uiText("projectInUse") };
    case "invalid_remote":
      return { text: uiText("gitInvalidRemote") };
    case "remote_has_credentials":
      return { text: uiText("gitRemoteHasCredentials") };
    case "unsupported_protocol":
      return { text: uiText("gitUnsupportedProtocol") };
    case "remote_mismatch":
      return {
        text: uiText("gitRemoteMismatch", {
          actual: typeof params.actual === "string" ? params.actual : "",
          expected: typeof params.expected === "string" ? params.expected : "",
        }),
      };
    case "no_git_remote":
      return { text: uiText("gitNoRemote") };
    case "not_git_repository":
      return { text: uiText("gitNotRepository") };
    case "duplicate_repo":
      return { text: uiText("gitDuplicateRepo") };
    case "machine_checkout_missing":
      return { text: uiText("gitCheckoutMissing") };
    case "invalid_branch":
      return { text: uiText("gitInvalidBranch") };
    case "remote_branch_timeout":
      return withDetail(uiText("gitRemoteBranchTimeout"));
    case "remote_branch_auth":
      return withDetail(uiText("gitRemoteBranchAuth"));
    case "remote_branch_not_found":
      return withDetail(uiText("gitRemoteBranchNotFound"));
    case "remote_branch_unreachable":
      return withDetail(uiText("gitRemoteBranchUnreachable"));
    case "remote_branch_bound_offline":
      return withDetail(
        uiText("gitRemoteBranchBoundOffline", {
          machines: typeof params.machines === "string" ? params.machines : "",
        }),
      );
    case "machine_offline":
      return withDetail(
        uiText("gitRemoteBranchMachineOffline", {
          name:
            name ||
            (typeof params.machineId === "string" ? params.machineId : ""),
        }),
      );
    case "remote_branch_failed":
      return withDetail(uiText("gitRemoteBranchFailed"));
    case "no_git":
    case "not_found":
    case "not_directory":
    case "denied":
    case "invalid":
    case "not_absolute":
      return { text: failureText(placeFailure(problem)) };
    default:
      return { text: problemText(problem) };
  }
}
