import type {
  ConversationInfo,
  ConversationResults,
  GlobalLeaderView,
  MemorySettings,
} from "@yuki/client-contracts";
import { cleanup, type JSX, signal, View } from "nsh";
import { Button, colors, Label, row } from "../../components";
import { EmptyState, type EmptyStatus } from "../../components/empty-state";
import { control, space, weight } from "../../components/tokens";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { Disclosure } from "../../ui";

type Page = ConversationResults["readMemory"];

export function memoryScope(
  host: ReturnType<typeof useHost>,
  id: string,
  info?: ConversationInfo,
): "personal" | "project" | undefined {
  if (
    !host.can("conversations.readMemory") ||
    info?.id !== id ||
    info.archived
  ) {
    return undefined;
  }
  if (info.type === "project" && info.isMain === true) {
    return "project";
  }
  const leader = host.section<GlobalLeaderView | null>(
    "conversations",
    "globalLeader",
  );
  return leader?.conversationId === id &&
    host.section<MemorySettings>("conversations", "memory")?.enabled === true
    ? "personal"
    : undefined;
}

export function MemoryPanel(props: {
  id: string;
  scope: "personal" | "project";
  phone: boolean;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const title = (): string =>
    uiText(props.scope === "personal" ? "memoryPersonal" : "memoryProject");
  const settings = (): MemorySettings | undefined =>
    host.section<MemorySettings>("conversations", "memory");
  const key = (): string =>
    JSON.stringify([
      host.address()?.origin,
      props.id,
      props.scope,
      settings()?.provider,
      settings()?.hasKey,
      settings()?.enabled,
      settings()?.revision,
    ]);
  // Always start folded at a new destination. Never carry a page or a pending read across.
  return (
    <Each of={[key()]} key={(value) => value}>
      {() => (
        <Disclosure.Root>
          <Disclosure.Trigger
            label={title()}
            style={{
              paddingHorizontal: props.phone ? space[16] : space[12],
              minHeight: props.phone ? control.touch : space[40],
            }}
          >
            <Label
              variant={props.phone ? "body" : "small"}
              weight={weight.medium}
            >
              {title()}
            </Label>
          </Disclosure.Trigger>
          <Disclosure.Content
            style={{
              paddingHorizontal: props.phone ? space[16] : space[12],
              paddingBottom: space[12],
              borderBottomWidth: 1,
              borderColor: c().border,
            }}
          >
            <If
              when={
                settings()?.provider === "everos" && settings()?.hasKey !== true
              }
              else={<MemoryReader id={props.id} phone={props.phone} />}
            >
              <Label variant="small" tone="muted">
                {uiText("memoryNeedKey")}
              </Label>
            </If>
          </Disclosure.Content>
        </Disclosure.Root>
      )}
    </Each>
  );
}

function MemoryReader(props: { id: string; phone: boolean }): JSX.Element {
  const host = useHost();
  const result = signal<Page>();
  const page = signal(1);
  const busy = signal(false);
  const failed = signal(false);
  let closed = false;
  const isClosed = (): boolean => closed;
  cleanup(() => {
    closed = true;
  });

  async function read(number: number): Promise<void> {
    if (isClosed() || busy()) {
      return;
    }
    busy.set(true);
    failed.set(false);
    try {
      const answer = await host.call("conversations", "readMemory", {
        conversationId: props.id,
        page: number,
      });
      if (isClosed()) {
        return;
      }
      result.set(answer);
      page.set(number);
    } catch {
      if (!isClosed()) {
        failed.set(true);
      }
    } finally {
      if (!isClosed()) {
        busy.set(false);
      }
    }
  }
  void read(1);

  const status = (): EmptyStatus => {
    if (failed()) {
      return "error";
    }
    return busy() ? "loading" : "empty";
  };
  const size = (): number => (props.phone ? control.touch : control.sm);
  return (
    <View style={{ gap: space[8] }}>
      <View style={{ ...row, gap: space[4] }}>
        <Label variant="caption" tone="muted" style={{ flex: 1 }}>
          {uiText(
            (result()?.provider ??
              host.section<MemorySettings>("conversations", "memory")
                ?.provider) === "everos"
              ? "memoryCloud"
              : "memoryLocal",
          )}
        </Label>
        <If when={page() > 1 || result()?.hasMore}>
          <Button
            label={uiText("memoryPrevious")}
            tooltip={uiText("memoryPrevious")}
            iconOnly
            icon="back"
            tone="ghost"
            size={size()}
            disabled={busy() || page() <= 1}
            onPress={() => void read(page() - 1)}
          />
          <Label variant="caption" tone="muted">
            {uiText("memoryPage", { page: page() })}
          </Label>
          <Button
            label={uiText("memoryNext")}
            tooltip={uiText("memoryNext")}
            iconOnly
            icon="right"
            tone="ghost"
            size={size()}
            disabled={busy() || result()?.hasMore !== true}
            onPress={() => void read(page() + 1)}
          />
        </If>
        <Button
          label={uiText("memoryReload")}
          tooltip={uiText("memoryReload")}
          iconOnly
          icon="refresh"
          tone="ghost"
          size={size()}
          busy={busy()}
          spinIcon
          onPress={() => void read(page())}
        />
      </View>
      <If when={result()?.enabled === false}>
        <Label variant="small" tone="muted">
          {uiText("memoryPaused")}
        </Label>
      </If>
      <If when={failed() || (result()?.text ?? "") === ""}>
        <EmptyState
          size="row"
          status={status()}
          loading={uiText("memoryLoading")}
          error={{ title: uiText("memoryReadFailed") }}
          empty={{ title: uiText("memoryEmpty") }}
        />
      </If>
      <If when={result()?.text}>
        {(text) => (
          <View selectable>
            <Label variant={props.phone ? "body" : "small"}>{text()}</Label>
          </View>
        )}
      </If>
    </View>
  );
}
