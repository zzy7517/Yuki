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
  const editing = signal(false);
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

  // A different client (or this one, before a reload) may own the outstanding call.
  async function resume() {
    const target = props.section.repo.target;
    const head = branch();
    if (
      !target.taskId ||
      !head ||
      generation ||
      disposed ||
      !host.can("taskWorkspace.pullRequestProgress")
    )
      return;
    const progress = await host
      .call("taskWorkspace", "pullRequestProgress", { ...target, branch: head })
      .catch(() => undefined);
    if (disposed || generation || head !== branch()) return;
    if (progress?.stage) {
      stage.set(progress.stage);
      timer = setTimeout(resume, 600);
    } else if (busy()) {
      stage.set(null);
      props.state.refreshReview?.(target, head);
    }
  }
  void resume();
  async function run(preview: boolean) {
    const target = props.section.repo.target;
    const head = branch();
    if (!target.taskId || !head || busy()) return;
    if (editing() && previewed()?.branch !== head) {
      issue.set(uiText("workspacePrStale"));
      return;
    }
    const token = ++generation;
    const args = { ...target, branch: head };
    stage.set("checking");
    issue.set("");
    const current = () =>
      !disposed && generation === token && head === branch();
    const poll = async () => {
      if (!current()) return;
      const progress = await host
        .call("taskWorkspace", "pullRequestProgress", args)
        .catch(() => undefined);
      if (!current()) return;
      if (progress?.stage) stage.set(progress.stage);
      timer = setTimeout(poll, 400);
    };
    if (host.can("taskWorkspace.pullRequestProgress"))
      timer = setTimeout(poll, 300);
    try {
      if (preview) {
        const result = await host.call(
          "taskWorkspace",
          "previewPullRequest",
          args,
          { timeoutMs: 150_000 },
        );
        if (!current()) return;
        previewed.set(result);
        title.set(result.title);
        body.set(result.body);

        draft.set(false);
        editing.set(true);
      } else {
        await props.state.createPullRequest?.(
          target,
          head,
          editing()
            ? {
                title: title().trim(),
                body: body(),
                base: previewed()?.base,
                previewVersion: previewed()?.version,
                draft: draft(),
                autoCommit: willCommit(),
              }
            : { autoCommit: false },
        );
        if (current()) editing.set(false);
      }
    } catch (error) {
      if (current()) {
        if (editing()) issue.set(failure(error));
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
      <If when={editing()}>
        <Modal
          title={uiText("workspacePrCreate")}
          phone={screen() === "phone"}
          dismissible={!busy()}
          onClose={() => editing.set(false)}
        >
          <SmoothScroll style={{ flexShrink: 1, minHeight: 0 }}>
            <View style={{ padding: space[16], gap: space[12] }}>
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
                  onPress={() => editing.set(false)}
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
