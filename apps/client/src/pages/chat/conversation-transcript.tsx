import {
  colors,
  grow,
  Label,
  row,
  layer,
  radius,
  shadow,
  space,
} from "../../ui";
import { floatingGlass } from "../../ui/glass";
import {
  coordinationMachines,
  projectChatLocation,
  hasProjectChats,
} from "../../services/project-chats";
import type { MessageView } from "@yuki/client-contracts";
import { type JSX, effect, signal, View, cleanup } from "nsh";
import type { createConversationOutline } from "./conversation-outline";
import { uiText } from "../../i18n";
import { ConversationTimeline } from "./conversation-timeline";
import { InsertMessage } from "./insert-message";
import type { ConversationViewProps } from "./conversation-controller";

/** The toast that says a late insert went in, as wide as the app's toasts. */
const lateInsertWidth = 356;
interface TranscriptProps extends ConversationViewProps {
  outline: ReturnType<typeof createConversationOutline>;
}

export function ConversationTranscript(view: TranscriptProps): JSX.Element {
  const {
    session: {
      props,
      host,
      phone,
      title,
      project,
      projectNames,
      globalHome,
      offline,
      directAgent,
      state: {
        info,
        summary,
        isDraft,
        target,
        shownTimeline,
        timeline,
        historical,
        capabilities,
        members,
        leaderId,
        outbox,
        indexed,
        ownNewest,
        deliveryRows,
        atEnd,
        history,
        paging,
        hasOlder,
        detached,
        restore,
        forgetOlder,
        messages,
      },
    },
    participants: { member, taskContext },
    navigation: { openTask },
    tabs: { ownOpenFileInCenter, links, openArtifact, chatActive },
    actions: { widgetDraft, quote, visiblePendingRun, retryFor },
    questions: { bindReveal, setVisibleRows },
  } = view.chat;
  const c = colors();
  const inserting = signal<
    { message: MessageView; recipients: string[] } | undefined
  >();
  const lateInsert = signal(false);
  // The late-insert toast goes by itself, as a toast does.
  effect(() => {
    if (!lateInsert()) {
      return;
    }
    const timer = setTimeout(() => {
      lateInsert.set(false);
    }, 6000);
    cleanup((): void => {
      clearTimeout(timer);
    });
  });
  const noCachedMessages = (): boolean => offline() && messages().length === 0;
  return (
    <>
      {/* Keep the composer at the bottom, including while the transcript is loading or empty. */}
      <View testID="conversation-messages" style={grow}>
        <ConversationTimeline
          globalLeader={globalHome()}
          onOpenFile={
            (props.fileOpenerInCenter ?? ownOpenFileInCenter)() ??
            (props.fileOpener ?? links.open)()
          }
          onOpenFileInCenter={(
            props.fileOpenerInCenter ?? ownOpenFileInCenter
          )()}
          directory={
            (directAgent() ?? "") !== "" &&
            !coordinationMachines(host, project())
              ? projectChatLocation(project())
              : undefined
          }
          revealer={bindReveal}
          onAtEnd={(near) => {
            atEnd.set(near);
          }}
          onVisibleRows={setVisibleRows}
          onAccessLost={props.onAccessLost}
          title={title()}
          projectNames={host.missing("projects") ? undefined : projectNames()}
          accessible={
            !host.missing(target()) &&
            (Boolean(summary() ?? info() ?? props.access) || isDraft())
          }
          onReadDraft={props.onReadDraft}
          messages={indexed()}
          taskRunStarts={props.taskSession?.runStarts()}
          pendingTaskRun={visiblePendingRun()}
          taskContext={taskContext()}
          deliveries={deliveryRows()}
          sendingId={ownNewest()}
          members={members()}
          onMember={(agentId) => {
            const named = members().find((m) => m.agentId === agentId);
            if (named) {
              member.set({
                id: agentId,
                session: named.sessionId ?? "",
              });
            }
          }}
          target={target()}
          loaded={Boolean(shownTimeline())}
          live={Boolean(timeline())}
          history={{
            paging,
            hasOlder,
            pageOlder: history,
            navigation: {
              detached,
              latest: forgetOlder,
              pageNewer: () => void history("after"),
              locate: async (id) => {
                await history("around", id);
              },
              restore,
              restored: () => {
                restore.set(undefined);
              },
            },
          }}
          noCachedMessages={noCachedMessages()}
          phone={phone()}
          captain={props.captain}
          outline={view.outline}
          onPending={props.onPending}
          writable={capabilities().writable}
          insert={{
            open: (message) => {
              lateInsert.set(false);
              inserting.set({
                message,
                recipients: indexed().recipients.get(message.id) ?? [],
              });
            },
            messageId: inserting()?.message.id,
            close: () => {
              inserting.set(undefined);
            },
            panel: () => (
              <If when={inserting()}>
                {(entry) => (
                  <InsertMessage
                    message={entry().message}
                    initialRecipients={entry().recipients}
                    recipients={() =>
                      indexed().recipients.get(entry().message.id) ?? []
                    }
                    phone={phone()}
                    onLate={() => {
                      lateInsert.set(true);
                    }}
                    onClose={() => {
                      inserting.set(undefined);
                    }}
                  />
                )}
              </If>
            ),
          }}
          onTask={props.onTaskPage ?? openTask}
          onWidgetDraft={(conversationId, contentText) => {
            widgetDraft.set({ conversationId, text: contentText });
          }}
          onOpenArtifact={openArtifact()}
          onQuote={(conversationId, contentText) => {
            quote.set({ conversationId, text: contentText });
          }}
          retryFor={retryFor}
          onEditMessage={
            capabilities().edit && outbox.canRewind()
              ? (message): void => {
                  outbox.beginRewind(message);
                }
              : undefined
          }
          searchActive={chatActive()}
          answering={
            // This host says who answers; an older host's chat of one is read by its member.
            hasProjectChats(host) && !historical()
              ? (leaderId() ?? undefined)
              : undefined
          }
        />
      </View>
      <If when={lateInsert()}>
        {/* A toast over the end of the transcript, just above the composer. */}
        <View style={{ height: 0, zIndex: layer.sticky }}>
          <View
            role="button"
            accessibilityLabel={uiText("dismiss")}
            onPress={() => {
              lateInsert.set(false);
            }}
            style={{
              ...row,
              position: "absolute",
              bottom: 12,
              right: 16,
              left: phone() ? 16 : undefined,
              width: phone() ? undefined : lateInsertWidth,
              gap: space[8],
              paddingVertical: space[12],
              paddingHorizontal: space[16],
              borderWidth: 1,
              borderColor: c().border,
              borderRadius: radius.lg,
              boxShadow: shadow().float,
              ...floatingGlass(c()),
              cursor: "pointer",
            }}
          >
            <Label variant="small" style={{ flex: 1 }}>
              {uiText("insertEnded")}
            </Label>
          </View>
        </View>
      </If>
    </>
  );
}
