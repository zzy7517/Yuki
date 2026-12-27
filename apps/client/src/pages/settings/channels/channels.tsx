/**
 * Messaging: a chat-platform account, the agent or legacy chat it belongs to, and who is heard.
 */
import {
  type ChannelPlatform,
  type ChannelResults,
  type ChannelStatus,
  type ChannelView,
  type ConversationSummary,
  CHANNEL_PLATFORMS,
  type AgentView,
} from "@yuki/client-contracts";

import { signal, View, windowSize, type JSX } from "nsh";

import { showToast } from "../../../components/toast";

import { uiText, useText } from "../../../i18n";
import { problemDetail } from "../../../services/problem-text";
import { follow, useHost } from "../../../services/host";
import { localizedDateTime } from "../../../services/time-format";
import {
  ConfirmDialog,
  createFieldValidation,
  dialogWidth,
  Empty,
  FormField,
  Modal,
  SettingCell,
  SettingGroup,
  SettingRow,
  settingTriggerStyle,
  ToggleSwitch,
  ActionMenu,
  ActionItem,
  Button,
  colors,
  Field,
  grow,
  Header,
  Label,
  row,
  Selectable,
  SmoothScroll,
  StatusDot,
  control,
  icon,
  space,
  weight,
} from "../../../ui";
import { SettingsPageContainer, SettingsPageHeader } from "../layout";
import { emptyStyle } from "../section";

const platformLabel = {
  telegram: "channelsPlatformTelegram",
  discord: "channelsPlatformDiscord",
  dingtalk: "channelsPlatformDingtalk",
  slack: "channelsPlatformSlack",
} as const satisfies Record<ChannelPlatform, string>;

const platformHelp = {
  telegram: "channelsTelegramHelp",
  discord: "channelsDiscordHelp",
  dingtalk: "channelsDingHelp",
  slack: "channelsSlackHelp",
} as const;

function failed(error: unknown): void {
  showToast({ title: problemDetail(error) });
}

const statusLabel = {
  connecting: "channelsStatusConnecting",
  connected: "channelsStatusConnected",
  needs_reauth: "channelsStatusReauth",
  error: "channelsStatusError",
  target_unavailable: "channelsStatusTarget",
  disabled: "channelsStatusDisabled",
} as const satisfies Record<ChannelStatus, string>;

export function ChannelsSettings(props: {
  phone: boolean;
  onBack: () => void;
  onAgent?: (id: string) => void;
  onConversation?: ((id: string) => void) | undefined;
}): JSX.Element {
  const host = useHost();
  const text = useText();
  follow(() => (host.can("channels.add") ? "channels" : undefined));
  const adding = signal(false);
  const editing = signal<ChannelView | undefined>();
  const removing = signal<ChannelView | undefined>();
  const channels = (): ChannelView[] => host.list<ChannelView>("channels");
  const choose = (agentId: string | null) =>
    void host.call("agents", "setDefault", { agentId }).catch(failed);
  const selected = (): AgentView | undefined =>
    host.people().find((agent) => agent.isDefault);
  const groups = (): ConversationSummary[] =>
    host
      .conversations()
      .filter((item) => !item.archived && item.kind === "group");

  return (
    <View style={grow}>
      <If when={props.phone}>
        <Header
          title={text("settings")}
          layout="phone"
          onBack={props.onBack}
          backIconSize={icon.md}
        />
      </If>
      <SmoothScroll style={grow} scrollbar={false}>
        <SettingsPageContainer phone={props.phone}>
          <SettingsPageHeader
            title={uiText("channels")}
            count={channels().length || undefined}
            description={uiText("channelsSettingsHint")}
            phone={props.phone}
            actions={
              <Button
                label={uiText("channelsAdd")}
                icon="plus"
                tone="primary"
                size={props.phone ? control.md : control.sm}
                disabled={!host.can("channels.add") || !selected()}
                onPress={() => {
                  adding.set(true);
                }}
              />
            }
          />
          <If when={host.can("agents.setDefault")}>
            <SettingGroup>
              <SettingRow
                wide
                name={uiText("channelsDefault")}
                hint={uiText(selected() ? "channelsHint" : "channelsChoose")}
              >
                <ActionMenu
                  label={uiText("channelsDefault")}
                  value={
                    selected()
                      ? `${selected()!.name} · ${selected()!.runtime}`
                      : uiText("channelsNone")
                  }
                  triggerStyle={settingTriggerStyle()}
                >
                  <ActionItem
                    label={uiText("channelsNone")}
                    checked={!selected()}
                    onSelect={() => {
                      choose(null);
                    }}
                  />
                  <Each of={host.people()} key={(one) => one.id}>
                    {(one) => (
                      <ActionItem
                        label={`${one().name} · ${one().runtime}`}
                        checked={one().isDefault === true}
                        onSelect={() => {
                          choose(one().id);
                        }}
                      />
                    )}
                  </Each>
                </ActionMenu>
              </SettingRow>
              <SettingCell
                style={{
                  ...row,
                  gap: space[8],
                  paddingHorizontal: space[16],
                  paddingVertical: space[12],
                  justifyContent: props.phone ? "flex-start" : "flex-end",
                  flexWrap: "wrap",
                }}
              >
                <If when={selected()}>
                  {(agent) => (
                    <Button
                      label={uiText("channelsRuntime")}
                      tone="plain"
                      size={props.phone ? control.md : control.sm}
                      onPress={() => props.onAgent?.(agent().id)}
                    />
                  )}
                </If>
                <Button
                  label={uiText("newAgent")}
                  tone="plain"
                  size={props.phone ? control.md : control.sm}
                  onPress={() => props.onAgent?.("new")}
                />
              </SettingCell>
            </SettingGroup>
          </If>
          <If
            when={channels().length === 0}
            else={
              <SettingGroup title={uiText("channelsAccountsGroup")}>
                <Each of={channels()} key={(item) => item.id}>
                  {(item) => (
                    <SettingCell>
                      <ChannelRow
                        item={item()}
                        onConversation={props.onConversation}
                        onAgent={props.onAgent}
                        onEnabled={(enabled) =>
                          void host
                            .call("channels", "setEnabled", {
                              channelId: item().id,
                              enabled,
                            })
                            .catch((error: unknown) => {
                              showToast({ title: problemDetail(error) });
                            })
                        }
                        onEdit={() => {
                          editing.set(item());
                        }}
                        onRemove={() => {
                          removing.set(item());
                        }}
                      />
                    </SettingCell>
                  )}
                </Each>
              </SettingGroup>
            }
          >
            <SettingGroup title={uiText("channelsAccountsGroup")}>
              <SettingCell style={emptyStyle}>
                <Empty title={uiText("channelsEmpty")} />
              </SettingCell>
            </SettingGroup>
          </If>
        </SettingsPageContainer>
      </SmoothScroll>
      <If when={adding()}>
        <ChannelForm
          phone={props.phone}
          groups={groups()}
          agentId={selected()?.id}
          onClose={() => {
            adding.set(false);
          }}
        />
      </If>
      <If when={editing()}>
        {(item) => (
          <ChannelForm
            phone={props.phone}
            groups={groups()}
            existing={item()}
            onClose={() => {
              editing.set(undefined);
            }}
          />
        )}
      </If>
      <If when={removing()}>
        {(item) => (
          <ConfirmDialog
            title={uiText("channelsRemoveTitle", { name: item().name })}
            description={uiText("channelsRemoveBody")}
            confirmLabel={uiText("channelsRemove")}
            tone="danger"
            phone={props.phone}
            onConfirm={() => {
              const id = item().id;
              removing.set(undefined);
              void host
                .call("channels", "remove", { channelId: id })
                .catch((error: unknown) => {
                  showToast({ title: problemDetail(error) });
                });
            }}
            onClose={() => {
              removing.set(undefined);
            }}
          />
        )}
      </If>
    </View>
  );
}

function ChannelRow(props: {
  item: ChannelView;
  onConversation?: ((id: string) => void) | undefined;
  onAgent?: ((id: string) => void) | undefined;
  onEnabled: (enabled: boolean) => void;
  onEdit: () => void;
  onRemove: () => void;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const agent = (): AgentView | undefined => host.agent(props.item.agentId);
  const repair = (): AgentView | undefined =>
    agent() ?? host.people().find((one) => one.isDefault);
  const legacy = (): ConversationSummary | undefined =>
    host
      .conversations()
      .find((one) => one.id === props.item.conversationId && !one.archived);
  const needsRepair = (): boolean | "" | undefined =>
    props.item.agentId &&
    (!agent() || props.item.chats?.some((chat) => chat.unavailable));
  const time = (stamp: number): string => localizedDateTime(stamp);
  const statusColor = (): string => {
    switch (props.item.status) {
      case "connected":
        return c().green;
      case "connecting":
        return c().blue;
      case "error":
      case "needs_reauth":
      case "target_unavailable":
        return c().warning;
      case "disabled":
        return c().faint;
    }
  };
  return (
    <View style={{ padding: space[16], gap: space[12] }}>
      <View style={{ ...row, gap: space[12], alignItems: "center" }}>
        <View style={{ ...row, flex: 1, minWidth: 0, gap: space[8] }}>
          <Label weight={weight.medium} lines={1} style={{ flexShrink: 1 }}>
            {props.item.name}
          </Label>
          <If
            when={
              props.item.name !== uiText(platformLabel[props.item.platform])
            }
          >
            <Label variant="caption" tone="muted" lines={1}>
              {uiText(platformLabel[props.item.platform])}
            </Label>
          </If>
        </View>
        <ToggleSwitch
          checked={props.item.enabled}
          label={uiText("channelsEnabled")}
          onChange={props.onEnabled}
        />
      </View>
      <View style={{ gap: space[4] }}>
        <View style={{ ...row, gap: space[8], alignItems: "center" }}>
          <StatusDot
            color={statusColor()}
            running={props.item.status === "connecting"}
            failed={props.item.status === "error"}
          />
          <Selectable style={{ flex: 1, minWidth: 0 }}>
            <Label
              variant="small"
              tone={
                props.item.status === "error" ||
                props.item.status === "needs_reauth"
                  ? "warning"
                  : "mutedInk"
              }
            >
              {uiText(statusLabel[props.item.status])}
              {props.item.lastError !== null && props.item.lastError !== ""
                ? ` · ${props.item.lastError}`
                : ""}
              {props.item.droppedCount > 0
                ? ` · ${uiText("channelsDropped", { count: props.item.droppedCount })}`
                : ""}
            </Label>
          </Selectable>
        </View>
        <If
          when={
            props.item.status === "error" ||
            props.item.status === "needs_reauth"
          }
        >
          <Label tone="warning" variant="small">
            {uiText("channelsFix")}
          </Label>
        </If>
        <Label variant="small" tone="muted">
          {[
            props.item.lastMessageAt !== null &&
            Boolean(props.item.lastMessageAt)
              ? uiText("channelsReceived", {
                  time: time(props.item.lastMessageAt),
                })
              : uiText("channelsWaiting"),
            !props.item.mirror
              ? `${uiText("channelsMirror")} · ${uiText(
                  "channelsStatusDisabled",
                )}`
              : props.item.lastReplyAt !== undefined &&
                  props.item.lastReplyAt !== null &&
                  Boolean(props.item.lastReplyAt)
                ? uiText("channelsReplied", {
                    time: time(props.item.lastReplyAt),
                  })
                : uiText("channelsNoReply"),
          ].join(" · ")}
        </Label>
        <If when={props.item.replyError}>
          {(reason) => (
            <Selectable>
              <Label variant="small" tone="warning">
                {uiText("channelsFailed", { reason: reason() })}
              </Label>
            </Selectable>
          )}
        </If>
      </View>
      <If when={needsRepair()}>
        <View style={{ gap: space[4] }}>
          <Label variant="small" tone="warning">
            {repair()
              ? uiText("channelsRepairHint", { name: repair()!.name })
              : uiText("channelsChoose")}
          </Label>
        </View>
      </If>
      <If
        when={
          props.item.status === "connected" &&
          !!agent() &&
          props.item.pairing &&
          (props.item.pairing.senderId === undefined ||
            props.item.pairing.senderId === "")
            ? props.item.pairing
            : undefined
        }
      >
        {(pair) => (
          <View style={{ gap: space[4] }}>
            <Label variant="small" tone="muted">
              {uiText("channelsCode")}
            </Label>
            <Selectable>
              <Label
                variant="small"
                mono
                tracking="code"
                weight={weight.strong}
              >
                {pair().code}
              </Label>
            </Selectable>
          </View>
        )}
      </If>
      <View style={{ ...row, gap: space[8], flexWrap: "wrap" }}>
        <If
          when={props.item.agentId}
          else={
            <Button
              label={legacy()?.name ?? uiText("channelsStatusTarget")}
              tone="plain"
              size={control.sm}
              onPress={() => {
                legacy()
                  ? props.onConversation?.(props.item.conversationId)
                  : props.onEdit();
              }}
            />
          }
        >
          <If when={agent()}>
            {(one) => (
              <Button
                label={`${one().name} · ${one().runtime}`}
                tone="plain"
                size={control.sm}
                onPress={() => props.onAgent?.(one().id)}
              />
            )}
          </If>
          <If when={needsRepair()}>
            <Button
              label={uiText("channelsRepair")}
              size={control.sm}
              disabled={!repair()}
              onPress={() =>
                void host
                  .call("channels", "update", {
                    channelId: props.item.id,
                    agentId: repair()?.id,
                  })
                  .catch(failed)
              }
            />
          </If>
          <Each of={props.item.chats ?? []} key={(chat) => chat.senderId}>
            {(chat) => (
              <If when={!chat().unavailable}>
                <Button
                  label={`${uiText("channelsGroup")} · ${chat().senderId}`}
                  tone="plain"
                  size={control.sm}
                  onPress={() => props.onConversation?.(chat().conversationId)}
                />
              </If>
            )}
          </Each>
          <If when={props.item.status === "connected" && !!agent()}>
            <If when={props.item.pairing?.senderId}>
              {(senderId) => (
                <Button
                  tone="primary"
                  size={control.sm}
                  label={uiText("channelsApprove", {
                    id: senderId(),
                  })}
                  onPress={() =>
                    void host
                      .call("channels", "confirmPair", {
                        channelId: props.item.id,
                        code: props.item.pairing!.code,
                        senderId: senderId(),
                      })
                      .catch(failed)
                  }
                />
              )}
            </If>
            <Button
              label={uiText(
                props.item.pairing ? "channelsNewCode" : "channelsPair",
              )}
              size={control.sm}
              tone={
                props.item.allowedSenders.length || props.item.pairing
                  ? "plain"
                  : "primary"
              }
              onPress={() =>
                void host
                  .call("channels", "pair", { channelId: props.item.id })
                  .catch(failed)
              }
            />
          </If>
        </If>
        <If when={props.item.enabled}>
          <Button
            label={uiText("channelsRetry")}
            tone="plain"
            size={control.sm}
            onPress={() => {
              props.onEnabled(true);
            }}
          />
        </If>
        <Button
          label={uiText("channelsEdit")}
          tone="plain"
          size={control.sm}
          onPress={props.onEdit}
        />
        <Button
          label={uiText("channelsRemove")}
          tone="ghost"
          size={control.sm}
          onPress={props.onRemove}
        />
      </View>
    </View>
  );
}

function ChannelForm(props: {
  phone: boolean;
  groups: ConversationSummary[];
  agentId?: string | undefined;
  /** Set when the form changes an account. The platform stays; a blank token keeps the saved one. */
  existing?: ChannelView;
  onClose: () => void;
}): JSX.Element {
  const host = useHost();
  const existing = props.existing;
  const bound = existing?.agentId ?? props.agentId;
  const legacy =
    !!existing && (existing.agentId === undefined || existing.agentId === "");
  const platform = signal<ChannelPlatform>(existing?.platform ?? "telegram");
  const name = signal(existing?.name ?? "");
  const token = signal("");
  const appKey = signal("");
  const conversationId = signal(existing?.conversationId ?? "");
  const senders = signal(existing?.allowedSenders.join(", ") ?? "");
  const mirror = signal(existing?.mirror ?? true);
  const enabled = signal(existing?.enabled ?? true);
  const saving = signal(false);
  const tokenLabel = (): string =>
    platform() === "dingtalk"
      ? "AppSecret"
      : platform() === "slack"
        ? "Bot token (xoxb-)"
        : uiText("channelsToken");
  const keyLabel = (): string =>
    uiText(
      platform() === "dingtalk" ? "channelsAppKeyDing" : "channelsAppKeySlack",
    );
  const needsKey = (): boolean =>
    platform() === "dingtalk" || platform() === "slack";
  const tokenField = createFieldValidation(() =>
    existing || token().trim() ? undefined : uiText("channelsTokenHint"),
  );
  const keyField = createFieldValidation(() =>
    existing || !needsKey() || appKey().trim()
      ? undefined
      : uiText(
          platform() === "dingtalk"
            ? "channelsAppKeyDing"
            : "channelsAppKeySlack",
        ),
  );
  const formHeight = (): number =>
    Math.min(dialogWidth.lg, windowSize().height - space[64] * 2);

  const senderIds = (): string[] =>
    senders()
      .split(/[,\n]/u)
      .map((item) => item.trim())
      .filter((item) => item !== "");

  async function save(): Promise<void> {
    tokenField.reveal();
    keyField.reveal();
    if (saving() || !tokenField.valid() || !keyField.valid()) {
      return;
    }
    saving.set(true);
    try {
      const nextToken = token().trim();
      const nextKey = appKey().trim();
      if (existing) {
        await host.call<ChannelResults["update"]>("channels", "update", {
          channelId: existing.id,
          name: name().trim(),
          ...(legacy ? { conversationId: conversationId() } : {}),
          ...(nextToken ? { token: nextToken } : {}),
          ...(needsKey() && nextKey ? { appKey: nextKey } : {}),
          ...(legacy || senders() !== existing.allowedSenders.join(", ")
            ? { allowedSenders: senderIds() }
            : {}),
          mirror: mirror(),
          enabled: enabled(),
        });
      } else {
        await host.call<ChannelResults["add"]>("channels", "add", {
          platform: platform(),
          name: name().trim() || uiText(platformLabel[platform()]),
          agentId: bound!,
          token: nextToken,
          ...(needsKey() ? { appKey: nextKey } : {}),
          allowedSenders: senderIds(),
          mirror: mirror(),
          enabled: enabled(),
        });
      }
      props.onClose();
    } catch (error) {
      showToast({ title: problemDetail(error) });
    } finally {
      saving.set(false);
    }
  }

  return (
    <Modal
      title={uiText(existing ? "channelsEditTitle" : "channelsAdd")}
      phone={props.phone}
      onClose={props.onClose}
    >
      <SmoothScroll style={{ maxHeight: formHeight() }}>
        <View style={{ gap: space[12], padding: space[16] }}>
          <If when={!legacy}>
            <Label weight={weight.medium}>
              {host.agent(bound)?.name ?? uiText("channelsStatusTarget")} ·{" "}
              {uiText(platformLabel[platform()])}
            </Label>
          </If>
          <SettingRow name={uiText("channelsPlatform")} wide>
            <If
              when={existing}
              else={
                <ActionMenu
                  label={uiText("channelsPlatform")}
                  value={uiText(platformLabel[platform()])}
                  triggerStyle={settingTriggerStyle()}
                >
                  <Each of={[...CHANNEL_PLATFORMS]}>
                    {(id) => (
                      <ActionItem
                        label={uiText(platformLabel[id()])}
                        checked={platform() === id()}
                        onSelect={() => {
                          if (platform() === id()) {
                            return;
                          }
                          token.set("");
                          appKey.set("");
                          platform.set(id());
                        }}
                      />
                    )}
                  </Each>
                </ActionMenu>
              }
            >
              <Label>{uiText(platformLabel[platform()])}</Label>
            </If>
          </SettingRow>
          <If when={!legacy}>
            <Label variant="small">{uiText("channelsVerify")}</Label>
          </If>
          <Label variant="small" tone="muted">
            {uiText(platformHelp[platform()])}
          </Label>
          <FormField label={uiText("channelsName")}>
            <Field
              placeholder={uiText(platformLabel[platform()])}
              label={uiText("channelsName")}
              value={name()}
              onChange={(value) => {
                name.set(value);
              }}
            />
          </FormField>
          <FormField label={tokenLabel()} error={tokenField.error()}>
            <Field
              label={tokenLabel()}
              value={token()}
              masked
              invalid={Boolean(tokenField.error())}
              placeholder={uiText(
                existing ? "channelsTokenKeep" : "channelsTokenHint",
              )}
              onBlur={tokenField.reveal}
              onChange={(value) => {
                token.set(value);
              }}
            />
          </FormField>
          <If when={needsKey()}>
            <FormField label={keyLabel()} error={keyField.error()}>
              <Field
                label={keyLabel()}
                value={appKey()}
                masked
                invalid={Boolean(keyField.error())}
                placeholder={uiText(
                  existing
                    ? "channelsTokenKeep"
                    : platform() === "dingtalk"
                      ? "channelsAppKeyDing"
                      : "channelsAppKeySlack",
                )}
                onBlur={keyField.reveal}
                onChange={(value) => {
                  appKey.set(value);
                }}
              />
            </FormField>
          </If>
          <If when={legacy}>
            <SettingRow name={uiText("channelsGroup")} wide>
              <ActionMenu
                label={uiText("channelsGroup")}
                value={
                  props.groups.find((one) => one.id === conversationId())
                    ?.name ?? uiText("channelsStatusTarget")
                }
                triggerStyle={settingTriggerStyle()}
              >
                <Each of={props.groups} key={(one) => one.id}>
                  {(one) => (
                    <ActionItem
                      label={one().name}
                      checked={conversationId() === one().id}
                      onSelect={() => {
                        conversationId.set(one().id);
                      }}
                    />
                  )}
                </Each>
              </ActionMenu>
            </SettingRow>
          </If>
          <Label variant="caption">{uiText("channelsSenders")}</Label>
          <If when={!legacy}>
            <Label variant="small" tone="muted">
              {uiText("channelsBlank")}
            </Label>
          </If>
          <Field
            label={uiText("channelsSenders")}
            value={senders()}
            placeholder={uiText("channelsSendersHint")}
            onChange={(value) => {
              senders.set(value);
            }}
          />
          <SettingRow
            name={uiText("channelsMirror")}
            hint={uiText("channelsMirrorHint")}
          >
            <ToggleSwitch
              checked={mirror()}
              label={uiText("channelsMirror")}
              onChange={(value) => {
                mirror.set(value);
              }}
            />
          </SettingRow>
          <SettingRow name={uiText("channelsEnabled")}>
            <ToggleSwitch
              checked={enabled()}
              label={uiText("channelsEnabled")}
              onChange={(value) => {
                enabled.set(value);
              }}
            />
          </SettingRow>
        </View>
      </SmoothScroll>
      <View style={{ padding: space[12] }}>
        <Button
          label={uiText("channelsSave")}
          disabled={
            !existing && (!token().trim() || (needsKey() && !appKey().trim()))
          }
          tone="primary"
          busy={saving()}
          onPress={() => void save()}
        />
      </View>
    </Modal>
  );
}
