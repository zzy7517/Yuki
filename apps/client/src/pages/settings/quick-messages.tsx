import type { QuickMessageView } from "@yuki/client-contracts";
import {
  filterQuickMessages,
  normalizeQuickMessageTitle,
  QUICK_MESSAGE_CONTENT_MAX,
  QUICK_MESSAGE_MAX_COUNT,
  QUICK_MESSAGE_TITLE_MAX,
  quickMessageCharCount,
  quickMessagePreview,
} from "@yuki/client-contracts";
import { WireError } from "@yuki/client-contracts/wire";
import type { Layout } from "../../components";
import { computed, effect, signal, View } from "nsh";
import {
  ActionItem,
  Button,
  Field,
  grow,
  Header,
  Label,
  Modal,
  row,
  SmoothScroll,
} from "../../components";
import { EmptyState } from "../../components/empty-state";
import { showToast } from "../../components/toast";
import { control, icon, space } from "../../components/tokens";
import { uiText, useText } from "../../i18n";
import { useFeatures } from "../../services/features";
import { follow, useHost } from "../../services/host";
import { problemText } from "../../services/problem-text";
import {
  Callout,
  ConfirmDialog,
  createFieldValidation,
  dialogWidth,
  FormField,
  SearchField,
} from "../../ui";
import { emptyStyle, EntityRow, SectionHeader } from "./section";

/** Multiline message field height inside the quick-message editor modal. */
const contentFieldHeight = 144;
/** Show inline search once the list has more than this many entries. */
const searchThreshold = 6;

function quickMessageProblemText(problem: unknown): string {
  if (problem instanceof WireError) {
    if (problem.problem?.code === "limit_reached") {
      const limit = problem.problem.params?.limit ?? QUICK_MESSAGE_MAX_COUNT;
      return uiText("quickMessageLimitReached", { limit: String(limit) });
    }
    if (problem.problem?.code === "not_found") {
      return uiText("quickMessageNotFound");
    }
  }
  return problemText(problem);
}

/**
 * Settings › Quick messages: manage host-persisted canned prompts shared across all chats and
 * task sessions.
 */
export function QuickMessagesSettings(props: {
  layout: Layout;
  onBack?: () => void;
}) {
  const host = useHost();
  const features = useFeatures();
  const text = useText();
  const phone = () => props.layout === "phone";
  const tall = () => props.layout !== "desktop";
  const supported = () => features.quickMessages();
  follow(() => (supported() ? "quickMessages" : undefined));

  const items = () => host.list<QuickMessageView>("quickMessages");
  const query = signal("");
  const filtering = () => query().trim().length > 0;
  const visible = computed(() => filterQuickMessages(items(), query()));
  const reordering = signal(false);
  const editorMode = signal<"new" | QuickMessageView | null>(null);
  const deleting = signal<QuickMessageView | null>(null);
  const deleteBusy = signal(false);
  const deleteError = signal<string | undefined>(undefined);

  // Clear stale search text once the list becomes empty so a newly created entry is never hidden.
  effect(() => {
    if (items().length === 0 && query() !== "") query.set("");
  });

  const canCreate = () => host.can("quickMessages.create");
  const canUpdate = () => host.can("quickMessages.update");
  const canDelete = () => host.can("quickMessages.delete");
  const canReorder = () => host.can("quickMessages.reorder");
  const atLimit = () => items().length >= QUICK_MESSAGE_MAX_COUNT;

  const actionSize = () => (tall() ? control.md : undefined);
  const actionStyle = () =>
    tall() ? { paddingHorizontal: space[12], gap: space[4] } : undefined;

  async function move(item: QuickMessageView, delta: -1 | 1) {
    if (reordering() || !canReorder()) return;
    const list = items();
    const index = list.findIndex((entry) => entry.id === item.id);
    const target = index + delta;
    if (index < 0 || target < 0 || target >= list.length) return;
    const next = [...list];
    const [picked] = next.splice(index, 1);
    if (!picked) return;
    next.splice(target, 0, picked);
    reordering.set(true);
    try {
      await host.action(() =>
        host.call("quickMessages", "reorder", {
          ids: next.map((entry) => entry.id),
        }),
      );
    } finally {
      reordering.set(false);
    }
  }

  async function confirmDelete() {
    const target = deleting();
    if (!target || deleteBusy()) return;
    deleteBusy.set(true);
    deleteError.set(undefined);
    try {
      await host.call("quickMessages", "delete", { id: target.id });
      deleting.set(null);
      showToast({ title: uiText("quickMessageDeleted") });
    } catch (problem) {
      deleteError.set(quickMessageProblemText(problem));
    } finally {
      deleteBusy.set(false);
    }
  }

  return (
    <View testID="quick-messages-settings" style={grow}>
      <If when={phone() && props.onBack}>
        <Header
          title={text("settings")}
          layout={props.layout}
          onBack={props.onBack}
          backIconSize={icon.md}
        />
      </If>
      <SectionHeader
        title={text("quickMessages")}
        count={supported() && items().length > 0 ? items().length : undefined}
        description={supported() ? uiText("quickMessagesHint") : undefined}
        phone={tall()}
      >
        <If when={supported() && canCreate() && items().length > 0}>
          <Button
            label={uiText("new")}
            size={actionSize()}
            style={actionStyle()}
            icon="plus"
            disabled={atLimit()}
            onPress={() => editorMode.set("new")}
          />
        </If>
      </SectionHeader>
      <If when={!supported()}>
        <EmptyState
          size="page"
          width="narrow"
          style={emptyStyle}
          status={
            host.state().status === "open" || host.state().ops.length > 0
              ? "error"
              : "loading"
          }
          loading={uiText("loadingEllipsis")}
          error={{
            title: uiText("quickMessagesUnsupported"),
            description: uiText("loadFailedUnsupported"),
          }}
          empty={{ title: uiText("quickMessagesUnsupported") }}
        />
      </If>
      <If when={supported()}>
        <If
          when={items().length > 0}
          else={
            <EmptyState
              size="page"
              width="narrow"
              style={emptyStyle}
              status="empty"
              loading={null}
              error={null}
              empty={{
                title: uiText("quickMessagesEmpty"),
                description: uiText("quickMessagesEmptyHint"),
                actions: canCreate()
                  ? [
                      {
                        label: uiText("quickMessageNew"),
                        icon: "plus",
                        onPress: () => editorMode.set("new"),
                      },
                    ]
                  : [],
              }}
            />
          }
        >
          <If when={items().length > searchThreshold || filtering()}>
            <View
              style={{
                paddingHorizontal: space[16],
                paddingTop: space[8],
                paddingBottom: space[8],
              }}
            >
              <SearchField
                label={uiText("quickMessagesSearchPlaceholder")}
                value={query()}
                compact={!phone()}
                onChange={query.set}
              />
            </View>
          </If>
          <If when={atLimit()}>
            <View
              style={{
                paddingHorizontal: space[16],
                paddingBottom: space[8],
              }}
            >
              <Label variant="small" tone="muted">
                {uiText("quickMessageLimitReached", {
                  limit: String(QUICK_MESSAGE_MAX_COUNT),
                })}
              </Label>
            </View>
          </If>
          <If
            when={visible().length > 0}
            else={
              <EmptyState
                size="page"
                width="narrow"
                style={emptyStyle}
                status="empty"
                loading={null}
                error={null}
                empty={{
                  title: uiText("quickMessagesNoMatches"),
                }}
              />
            }
          >
            <SmoothScroll style={grow} scrollbar={false}>
              <Each of={visible()} key={(item) => item.id}>
                {(item) => {
                  const index = () =>
                    items().findIndex((entry) => entry.id === item().id);
                  const hasMenu = () =>
                    canUpdate() ||
                    canDelete() ||
                    (canReorder() && !filtering() && items().length > 1);
                  return (
                    <EntityRow
                      title={item().title}
                      lane={false}
                      meta={
                        <Label variant="small" tone="muted" lines={1}>
                          {quickMessagePreview(item().content)}
                        </Label>
                      }
                      onPress={
                        canUpdate() ? () => editorMode.set(item()) : undefined
                      }
                      menuLabel={item().title}
                      menuDisabled={reordering()}
                      menu={
                        hasMenu() ? (
                          <>
                            <If when={canUpdate()}>
                              <ActionItem
                                label={uiText("edit")}
                                onSelect={() => editorMode.set(item())}
                              />
                            </If>
                            <If
                              when={
                                canReorder() &&
                                !filtering() &&
                                items().length > 1
                              }
                            >
                              <ActionItem
                                label={uiText("quickMessageMoveUp")}
                                disabled={index() <= 0 || reordering()}
                                onSelect={() => void move(item(), -1)}
                              />
                              <ActionItem
                                label={uiText("quickMessageMoveDown")}
                                disabled={
                                  index() < 0 ||
                                  index() >= items().length - 1 ||
                                  reordering()
                                }
                                onSelect={() => void move(item(), 1)}
                              />
                            </If>
                            <If when={canDelete()}>
                              <ActionItem
                                label={uiText("delete")}
                                onSelect={() => {
                                  deleteError.set(undefined);
                                  deleting.set(item());
                                }}
                              />
                            </If>
                          </>
                        ) : undefined
                      }
                    />
                  );
                }}
              </Each>
            </SmoothScroll>
          </If>
        </If>
      </If>
      <QuickMessageEditorDialog
        mode={editorMode()}
        phone={phone()}
        onClose={() => editorMode.set(null)}
      />
      <If when={deleting()}>
        {(target) => (
          <ConfirmDialog
            title={uiText("quickMessageDeleteTitle")}
            description={uiText("quickMessageDeleteDescription", {
              title: target().title,
            })}
            confirmLabel={uiText("quickMessageDeleteAction")}
            tone="danger"
            phone={phone()}
            busy={deleteBusy()}
            error={deleteError()}
            modalFocus
            onConfirm={() => void confirmDelete()}
            onClose={() => deleting.set(null)}
          />
        )}
      </If>
    </View>
  );
}

function QuickMessageEditorDialog(props: {
  mode: "new" | QuickMessageView | null;
  phone: boolean;
  onClose: () => void;
}) {
  const host = useHost();
  const title = signal("");
  const content = signal("");
  const busy = signal(false);
  const submitError = signal<string | undefined>(undefined);

  const titleCheck = createFieldValidation(() => {
    const clean = normalizeQuickMessageTitle(title());
    if (clean === "") return uiText("quickMessageTitleRequired");
    if (quickMessageCharCount(clean) > QUICK_MESSAGE_TITLE_MAX) {
      return uiText("quickMessageTitleTooLong", {
        max: String(QUICK_MESSAGE_TITLE_MAX),
      });
    }
    return undefined;
  });

  const contentCheck = createFieldValidation(() => {
    const value = content();
    if (value.trim() === "") return uiText("quickMessageContentRequired");
    if (quickMessageCharCount(value) > QUICK_MESSAGE_CONTENT_MAX) {
      return uiText("quickMessageContentTooLong", {
        max: String(QUICK_MESSAGE_CONTENT_MAX),
      });
    }
    return undefined;
  });

  effect(() => {
    const current = props.mode;
    if (current === null) return;
    title.set(current === "new" ? "" : current.title);
    content.set(current === "new" ? "" : current.content);
    titleCheck.reset();
    contentCheck.reset();
    submitError.set(undefined);
    busy.set(false);
  });

  const editing = () => props.mode !== null && props.mode !== "new";
  const valid = () => titleCheck.valid() && contentCheck.valid();

  async function save() {
    const current = props.mode;
    if (current === null || busy()) return;
    titleCheck.reveal();
    contentCheck.reveal();
    if (!valid()) return;
    busy.set(true);
    submitError.set(undefined);
    try {
      const normalizedTitle = normalizeQuickMessageTitle(title());
      if (current === "new") {
        await host.call("quickMessages", "create", {
          title: normalizedTitle,
          content: content(),
        });
        props.onClose();
        showToast({ title: uiText("quickMessageCreated") });
      } else {
        await host.call("quickMessages", "update", {
          id: current.id,
          title: normalizedTitle,
          content: content(),
        });
        props.onClose();
        showToast({ title: uiText("quickMessageUpdated") });
      }
    } catch (problem) {
      submitError.set(quickMessageProblemText(problem));
    } finally {
      busy.set(false);
    }
  }

  return (
    <If when={props.mode !== null}>
      <Modal
        title={uiText(editing() ? "quickMessageEdit" : "quickMessageNew")}
        width={dialogWidth.md}
        phone={props.phone}
        sheet={props.phone}
        modalFocus
        overPhoneNavigation
        dismissible={!busy()}
        onClose={props.onClose}
      >
        <SmoothScroll
          style={{ flexShrink: 1 }}
          contentStyle={{ padding: space[16], gap: space[12] }}
        >
          <If when={submitError()}>
            {(message) => <Callout tone="danger" title={message()} />}
          </If>
          <FormField
            label={uiText("quickMessageTitleLabel")}
            error={titleCheck.error()}
          >
            <Field
              label={uiText("quickMessageTitleLabel")}
              value={title()}
              placeholder={uiText("quickMessageTitlePlaceholder")}
              invalid={Boolean(titleCheck.error())}
              autoFocus={!props.phone}
              onChange={title.set}
              onBlur={titleCheck.reveal}
              onSubmit={() => void save()}
            />
          </FormField>
          <FormField
            label={uiText("quickMessageContentLabel")}
            error={contentCheck.error()}
          >
            <Field
              multiline
              label={uiText("quickMessageContentLabel")}
              value={content()}
              placeholder={uiText("quickMessageContentPlaceholder")}
              invalid={Boolean(contentCheck.error())}
              onChange={content.set}
              onBlur={contentCheck.reveal}
              style={{ height: contentFieldHeight, padding: space[12] }}
            />
          </FormField>
        </SmoothScroll>
        <If
          when={props.phone}
          else={
            <View
              style={{
                ...row,
                justifyContent: "flex-end",
                gap: space[8],
                paddingHorizontal: space[16],
                paddingBottom: space[16],
                paddingTop: space[8],
              }}
            >
              <Button
                label={uiText("cancel")}
                tone="ghost"
                exit
                size={control.md}
                disabled={busy()}
                onPress={props.onClose}
              />
              <Button
                label={uiText(
                  editing()
                    ? "quickMessageSaveAction"
                    : "quickMessageAddAction",
                )}
                tone="primary"
                size={control.md}
                busy={busy()}
                disabled={busy() || !valid()}
                onPress={() => void save()}
              />
            </View>
          }
        >
          <View
            style={{
              padding: space[16],
              gap: space[8],
              flexDirection: "column-reverse",
            }}
          >
            <Button
              label={uiText("cancel")}
              tone="ghost"
              exit
              size={control.touch}
              disabled={busy()}
              onPress={props.onClose}
            />
            <Button
              label={uiText(
                editing() ? "quickMessageSaveAction" : "quickMessageAddAction",
              )}
              tone="primary"
              size={control.touch}
              busy={busy()}
              disabled={busy() || !valid()}
              onPress={() => void save()}
            />
          </View>
        </If>
      </Modal>
    </If>
  );
}
