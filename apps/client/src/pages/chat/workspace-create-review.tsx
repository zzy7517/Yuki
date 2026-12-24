import type {
  WorkspacePrStage,
  WorkspacePrPreview,
} from "@yuki/client-contracts";
import { cleanup, signal, View } from "nsh";
import { Button, Label, row, Screen, SmoothScroll } from "../../components";
import { control, icon, space } from "../../components/tokens";
import { showToast } from "../../components/toast";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { CheckControl, Field, Modal } from "../../ui";
import type { ChangesState } from "./workspace-changes";
import { codeOf, syncFailure } from "./workspace-policy";

type Section = ReturnType<ChangesState["sections"]>[number];

export function canCreateReview(state: ChangesState, section: Section) {
  const branch = section.answer?.branch;
  return Boolean(
    state.createPullRequest &&
      section.repo.target.taskId &&
      branch &&
      branch !== "main" &&
      branch !== "master" &&
      !state.pullRequest(section.repo.target) &&
      section.answer?.isGit !== false &&
      !section.working.some((file) => file.change === "conflicted"),
  );
}

const stages = {
  checking: "workspacePrChecking",
  committing: "workspacePrCommitting",
  pushing: "workspacePrPushing",
  generating: "workspacePrGenerating",
  creating: "workspacePrCreating",
} as const;

function failure(error: unknown) {
  switch (codeOf(error)) {
    case "gh_auth":
    case "gh_missing":
      return uiText("workspacePrGh");
    case "glab_auth":
    case "glab_missing":
      return uiText("workspacePrGlab");
    case "needs_force_push":
      return uiText("workspacePrForce");
    case "pr_lookup_failed":
      return uiText("workspacePrLookup");
    case "pr_generation_unavailable":
      return uiText("workspacePrGenerationUnavailable");
    case "pr_generation_failed":
      return uiText("workspacePrGenerationFailed");
    case "pr_create_failed":
      return uiText("workspacePrUnconfirmed");
    case "push_failed":
      return uiText("workspacePrPushFailed");
    case "pr_fetch_base":
      return uiText("workspacePrFetch");
    case "no_target":
    case "pr_remote":
      return uiText("workspacePrRemote");
    case "remote_upgrade":
      return uiText("workspacePrUpgrade");
    case "pr_head_changed":
      return uiText("workspacePrHeadChanged");
    case "pr_commit_changed":
      return uiText("workspacePrCommitChanged");
    case "branch_changed":
    case "dirty_workspace":
      return uiText("workspacePrStale");
    case "default_branch":
      return uiText("workspacePrDefault");
    case "unresolved_conflicts":
      return uiText("workspacePrConflicts");
    case "no_changes":
      return uiText("workspacePrEmpty");
    default:
      return syncFailure(error);
  }
}

/** A single Host call owns each run. Polling is only for the label and may stop on unmount. */
export function CreateReview(props: { state: ChangesState; section: Section }) {
  const host = useHost();
  const screen = Screen();
  const stage = signal<WorkspacePrStage | null>(null);
  const title = signal("");
  const body = signal("");
  const draft = signal(false);
  const previewed = signal<WorkspacePrPreview | undefined>(undefined);
  const willCommit = () => Boolean(previewed()?.changeCount);
  const issue = signal("");
  const dirty = () =>
    props.section.working.length > 0 ||
    props.section.answer?.truncated === true;
  const busy = () => stage() !== null;
  let disposed = false;
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => {
    disposed = true;
    clearTimeout(timer);
  });
  const branch = () => props.section.answer?.branch;

  // The original call owns its completion. After a reload we only observe it.
  async function observe(token: number, head: string) {
    const target = props.section.repo.target;
    const current = () =>
      !disposed && token === generation && head === branch();
    if (
      !current() ||
      !target.taskId ||
      !host.can("taskWorkspace.pullRequestProgress")
    )
      return;
    const progress = await host
      .call("taskWorkspace", "pullRequestProgress", { ...target, branch: head })
      .catch(() => undefined);
    if (!current()) return;
    if (progress?.stage) stage.set(progress.stage);
    else if (token === 0 && progress) {
      if (busy()) {
        stage.set(null);
        props.state.refreshReview?.(target, head);
      }
      return;
    }
    if (busy()) timer = setTimeout(() => void observe(token, head), 500);
  }
  const initial = branch();
  if (initial) void observe(0, initial);

  async function run(preview: boolean) {
    const target = props.section.repo.target;
    const head = branch();
    if (!target.taskId || !head || busy()) return;
    const confirmed = previewed();
    if (confirmed && confirmed.branch !== head) {
      issue.set(uiText("workspacePrStale"));
      return;
    }
    const token = ++generation;
    const args = { ...target, branch: head };
    stage.set("checking");
    issue.set("");
    const current = () =>
      !disposed && generation === token && head === branch();
    timer = setTimeout(() => void observe(token, head), 300);
    try {
      if (preview) {
        const result = await host.call(
          "taskWorkspace",
          "previewPullRequest",
          args,
          { timeoutMs: 150_000 },
        );
        if (!current()) return;
        title.set(result.title);
        body.set(result.body);
        draft.set(false);
        previewed.set(result);
      } else {
        await props.state.createPullRequest?.(
          target,
          head,
          confirmed
            ? {
                title: title().trim(),
                body: body(),
                base: confirmed.base,
                previewVersion: confirmed.version,
                draft: draft(),
                autoCommit: confirmed.changeCount > 0,
              }
            : { autoCommit: false },
        );
        if (current()) previewed.set(undefined);
      }
    } catch (error) {
      if (current()) {
        if (confirmed) issue.set(failure(error));
        else showToast({ title: failure(error), tone: "warning" });
      }
    } finally {
      ++generation;
      clearTimeout(timer);
      if (!disposed) stage.set(null);
    }
  }
  const action = () => {
    const current = stage();
    return current ? uiText(stages[current]) : uiText("workspacePrCreate");
  };
  const disabled = () =>
    busy() || host.state().status !== "open" || props.state.reading();
  return (
    <If
      when={
        host.can("taskWorkspace.createPullRequest") &&
        host.can("taskWorkspace.previewPullRequest")
      }
    >
      <View style={{ ...row, alignItems: "center" }}>
        <Button
          label={action()}
          tooltip={
            dirty()
              ? uiText("workspacePrScope", { branch: branch() ?? "" })
              : uiText("workspacePrPush")
          }
          icon="gitPullRequest"
          iconSize={icon.sm}
          tone="plain"
          size={control.sm}
          labelVariant="caption"
          disabled={disabled()}
          onPress={() => void run(dirty())}
        />
        <Button
          label={uiText("workspacePrOptions")}
          tooltip={uiText("workspacePrOptions")}
          icon="down"
          iconOnly
          tone="ghost"
          size={control.sm}
          iconSize={icon.sm}
          disabled={disabled()}
          onPress={() => void run(true)}
        />
      </View>
      <If when={Boolean(previewed())}>
        <Modal
          title={uiText("workspacePrCreate")}
          phone={screen() === "phone"}
          dismissible={!busy()}
          onClose={() => previewed.set(undefined)}
        >
          <SmoothScroll style={{ flexShrink: 1, minHeight: 0 }}>
            <View style={{ padding: space[16], gap: space[12] }}>
              <Label variant="caption" mono tone="muted">
                {previewed()?.repo}
              </Label>
              <Label variant="small" mono>
                {uiText("workspacePrTarget", {
                  branch: previewed()?.branch,
                  base: previewed()?.base,
                })}
              </Label>
              <If when={willCommit()}>
                <Label variant="small" tone="warningInk">
                  {uiText("workspacePrCount", {
                    count: previewed()?.changeCount,
                  })}
                </Label>
                <Label variant="caption" mono lines={3} tone="muted">
                  {previewed()?.paths.join(" · ")}
                </Label>
              </If>
              <If
                when={Boolean(previewed()?.generationError) && !title().trim()}
              >
                <Label variant="small" tone="warningInk">
                  {uiText("workspacePrManual")}
                </Label>
              </If>
              <Field
                label={uiText("workspacePrTitle")}
                value={title()}
                readonly={busy()}
                onChange={title.set}
              />
              <Field
                label={uiText("workspacePrBody")}
                multiline
                value={body()}
                readonly={busy()}
                onChange={body.set}
                style={{ height: space[64] * 3 }}
              />
              <CheckControl
                label={uiText("workspacePrMakeDraft")}
                checked={draft()}
                size={icon.md}
                disabled={busy()}
                onChange={draft.set}
                style={{ ...row, alignItems: "center", gap: space[8] }}
              >
                <Label variant="small">{uiText("workspacePrMakeDraft")}</Label>
              </CheckControl>
              <If when={issue()}>
                <View role="alert">
                  <Label variant="small" tone="red">
                    {issue()}
                  </Label>
                </View>
              </If>
              <View
                style={{
                  ...row,
                  justifyContent: "flex-end",
                  gap: space[8],
                  flexWrap: "wrap",
                }}
              >
                <Button
                  label={uiText("cancel")}
                  tone="ghost"
                  disabled={busy()}
                  onPress={() => previewed.set(undefined)}
                />
                <Button
                  label={
                    busy()
                      ? action()
                      : uiText(
                          willCommit()
                            ? "workspacePrConfirm"
                            : "workspacePrPush",
                        )
                  }
                  tone="primary"
                  disabled={disabled() || !title().trim()}
                  onPress={() => void run(false)}
                />
              </View>
            </View>
          </SmoothScroll>
        </Modal>
      </If>
    </If>
  );
}
