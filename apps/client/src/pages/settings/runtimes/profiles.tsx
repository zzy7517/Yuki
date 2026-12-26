import {
  isIsolatedProfileRuntime,
  isMultiAccountRestrictedRuntime,
  RUNTIME_PROFILE_MAX_LABEL,
  type AgentRuntimeAccount,
  type AgentRuntimeInfo,
  type MachineView,
  type RuntimeProfileResults,
  type RuntimeProfileView,
} from "@yuki/client-contracts";
import { signal, View } from "nsh";
import {
  Button,
  colors,
  Field,
  Icon,
  Label,
  row,
  Selectable,
} from "../../../components";
import {
  border,
  control,
  icon,
  radius,
  space,
  weight,
} from "../../../components/tokens";
import { localizedText as tr, uiText } from "../../../i18n";
import { useHost } from "../../../services/host";
import { problemText } from "../../../services/problem-text";
import { Badge, ConfirmDialog, ToggleSwitch } from "../../../ui";
import { RuntimeAdminPanel } from "./admin";
import type { RuntimeListing } from "./listing";
import { AccountParts } from "./runtime-list";

function ProfileItem(props: {
  listing: RuntimeListing;
  machine: MachineView;
  runtime: AgentRuntimeInfo;
  profile: RuntimeProfileView;
  phone: boolean;
  initialOpen?: boolean;
}) {
  const host = useHost();
  const c = colors();
  const open = signal(props.initialOpen === true);
  const editing = signal(false);
  const labelDraft = signal(props.profile.label);
  const saving = signal(false);
  const confirmDelete = signal(false);
  const deleting = signal(false);
  const itemError = signal("");

  const account = () =>
    props.listing.account(props.machine, props.runtime.id, props.profile.id);
  const canUpdate = () => host.can("runtimeProfiles.update");
  const canDelete = () => host.can("runtimeProfiles.delete");

  const ensureLoaded = () =>
    props.listing.loadAccount(
      props.machine,
      props.runtime.id,
      false,
      props.profile.id,
    );

  if (props.initialOpen) {
    ensureLoaded();
  }

  async function saveLabel() {
    const next = labelDraft().trim();
    if (!next || saving()) return;
    saving.set(true);
    itemError.set("");
    try {
      await host.call<RuntimeProfileResults["update"]>(
        "runtimeProfiles",
        "update",
        { profileId: props.profile.id, label: next },
      );
      editing.set(false);
    } catch (error) {
      itemError.set(problemText(error, host.names));
    } finally {
      saving.set(false);
    }
  }

  async function toggleSharedAssets(next: boolean) {
    if (saving()) return;
    saving.set(true);
    itemError.set("");
    try {
      await host.call<RuntimeProfileResults["update"]>(
        "runtimeProfiles",
        "update",
        { profileId: props.profile.id, sharedHostAssets: next },
      );
    } catch (error) {
      itemError.set(problemText(error, host.names));
    } finally {
      saving.set(false);
    }
  }

  async function removeProfile() {
    if (deleting()) return;
    deleting.set(true);
    itemError.set("");
    try {
      await host.call<RuntimeProfileResults["delete"]>(
        "runtimeProfiles",
        "delete",
        { profileId: props.profile.id },
        { timeoutMs: 65_000 },
      );
      confirmDelete.set(false);
    } catch (error) {
      itemError.set(problemText(error, host.names));
    } finally {
      deleting.set(false);
    }
  }

  return (
    <View
      testID={`runtime-profile-${props.profile.id}`}
      style={{
        borderWidth: border.hair,
        borderColor: c().border,
        borderRadius: radius.md,
        backgroundColor: c().canvas,
        overflow: "hidden",
      }}
    >
      <View
        role="button"
        accessibilityLabel={`${props.profile.label}`}
        accessibilityState={{ expanded: open() }}
        onPress={() => {
          const next = !open();
          open.set(next);
          if (next) ensureLoaded();
        }}
        hoverStyle={{ backgroundColor: c().selectedSoft }}
        style={{
          ...row,
          minHeight: props.phone ? control.touch : control.lg,
          paddingHorizontal: space[12],
          paddingVertical: space[4],
          gap: space[8],
          cursor: "pointer",
        }}
      >
        <Icon name={open() ? "down" : "right"} size={icon.sm} tone="muted" />
        <Label
          variant="small"
          weight={weight.medium}
          lines={1}
          style={{ flex: 1, minWidth: 0 }}
        >
          {props.profile.label}
        </Label>
        <If when={props.profile.sharedHostAssets}>
          <Badge label={tr("Shared skills", "共享宿主技能")} />
        </If>
        <If when={account()?.state === "ready" ? account() : undefined}>
          {(ready) => {
            const auth = () =>
              (ready() as { state: "ready"; account: AgentRuntimeAccount })
                .account.auth;
            return (
              <If when={auth()}>
                {(value) => (
                  <Label
                    variant="caption"
                    tone={value().kind === "logged_in" ? "green" : "warning"}
                  >
                    {value().kind === "logged_in"
                      ? uiText("runtimeSignedIn")
                      : uiText("runtimeSignedOut")}
                  </Label>
                )}
              </If>
            );
          }}
        </If>
      </View>
      <If when={open()}>
        <View
          style={{
            gap: space[8],
            paddingHorizontal: space[12],
            paddingVertical: space[12],
            borderTopWidth: border.hair,
            borderColor: c().border,
          }}
        >
          <If when={account()}>
            <If
              when={account()?.state === "ready" ? account() : undefined}
              else={
                <Selectable>
                  <Label variant="small" tone="muted">
                    {account()?.state === "error"
                      ? (account() as { message: string }).message
                      : uiText("modelReadLoading")}
                  </Label>
                </Selectable>
              }
            >
              {(ready) => (
                <>
                  <AccountParts
                    runtime={props.runtime}
                    machine={props.machine}
                    account={
                      (ready() as { account: AgentRuntimeAccount }).account
                    }
                    isolatedProfile
                  />
                  <RuntimeAdminPanel
                    listing={props.listing}
                    machine={props.machine}
                    runtime={props.runtime.id}
                    account={
                      (ready() as { account: AgentRuntimeAccount }).account
                    }
                    profileId={props.profile.id}
                    profileLabel={props.profile.label}
                  />
                </>
              )}
            </If>
          </If>
          <If when={canUpdate()}>
            <View
              style={{
                ...row,
                gap: space[12],
                paddingTop: space[8],
                borderTopWidth: border.hair,
                borderColor: c().border,
              }}
            >
              <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
                <Label variant="small">
                  {tr(
                    "Share host skills & instructions (read-only)",
                    "只读共享宿主技能与指令",
                  )}
                </Label>
                <Label variant="caption" tone="muted">
                  {tr(
                    "Links allowlisted skills and instruction files (CLAUDE.md / AGENTS.md) only. Never shares credentials, settings, or history.",
                    "仅链接白名单内的宿主 skills 与指令文件（CLAUDE.md / AGENTS.md），绝不共享凭证、设置或历史会话。",
                  )}
                </Label>
              </View>
              <ToggleSwitch
                label={tr(
                  "Share host skills & instructions (read-only)",
                  "只读共享宿主技能与指令",
                )}
                checked={props.profile.sharedHostAssets}
                disabled={saving()}
                onChange={(next) => void toggleSharedAssets(next)}
              />
            </View>
          </If>
          <If when={editing()}>
            <View style={{ ...row, gap: space[8] }}>
              <Field
                label={tr("Account name", "账号名称")}
                value={labelDraft()}
                onChange={labelDraft.set}
                maxLength={RUNTIME_PROFILE_MAX_LABEL}
                onSubmit={() => void saveLabel()}
                style={{ flex: 1 }}
              />
              <Button
                label={uiText("save")}
                tone="primary"
                size={control.sm}
                busy={saving()}
                disabled={!labelDraft().trim()}
                onPress={() => void saveLabel()}
              />
              <Button
                label={uiText("cancel")}
                tone="ghost"
                size={control.sm}
                disabled={saving()}
                onPress={() => {
                  editing.set(false);
                  labelDraft.set(props.profile.label);
                  itemError.set("");
                }}
              />
            </View>
          </If>
          <If when={!editing() && (canUpdate() || canDelete())}>
            <View style={{ ...row, flexWrap: "wrap", gap: space[4] }}>
              <If when={canUpdate()}>
                <Button
                  label={tr("Rename", "重命名")}
                  tone="ghost"
                  size={control.sm}
                  disabled={saving() || deleting()}
                  onPress={() => {
                    labelDraft.set(props.profile.label);
                    itemError.set("");
                    editing.set(true);
                  }}
                />
              </If>
              <If when={canDelete()}>
                <Button
                  label={tr("Delete account", "删除账号")}
                  tone="ghost"
                  size={control.sm}
                  labelTone="muted"
                  disabled={saving() || deleting()}
                  onPress={() => {
                    itemError.set("");
                    confirmDelete.set(true);
                  }}
                />
              </If>
            </View>
          </If>
          <If when={itemError() && !confirmDelete()}>
            <Selectable>
              <Label variant="small" tone="warning">
                {itemError()}
              </Label>
            </Selectable>
          </If>
        </View>
      </If>
      <If when={confirmDelete()}>
        <ConfirmDialog
          title={tr("Delete isolated account?", "删除独立账号？")}
          description={tr(
            `Remove "${props.profile.label}"? Its credentials and isolated directory will be cleared and signed out. Past chats and task history stay intact.`,
            `删除「${props.profile.label}」？系统将退出登录并清理该账号的凭证与隔离配置目录，历史聊天与任务记录会完整保留。`,
          )}
          confirmLabel={tr("Delete account", "删除账号")}
          tone="danger"
          phone={props.phone}
          busy={deleting()}
          error={itemError() || undefined}
          modalFocus
          onConfirm={() => void removeProfile()}
          onClose={() => {
            if (!deleting()) confirmDelete.set(false);
          }}
        />
      </If>
    </View>
  );
}

/**
 * Isolated multi-account management section rendered inside a runtime's expanded
 * detail panel in Settings › Runtimes.
 */
export function RuntimeProfilesSection(props: {
  listing: RuntimeListing;
  machine: MachineView;
  runtime: AgentRuntimeInfo;
  phone: boolean;
}) {
  const host = useHost();
  const c = colors();
  const adding = signal(false);
  const newLabel = signal("");
  const shareHostAssets = signal(false);
  const creating = signal(false);
  const createError = signal("");
  const justCreatedId = signal<string | undefined>(undefined);

  const canCreate = () => host.can("runtimeProfiles.create");
  const supported = () => isIsolatedProfileRuntime(props.runtime.id);
  const restricted = () => isMultiAccountRestrictedRuntime(props.runtime.id);
  const profiles = () =>
    props.listing.profiles(props.machine, props.runtime.id);

  async function createProfile() {
    const label = newLabel().trim();
    if (!label || creating() || !supported()) return;
    creating.set(true);
    createError.set("");
    try {
      const result = await host.call<RuntimeProfileResults["create"]>(
        "runtimeProfiles",
        "create",
        {
          machineId: props.machine.id,
          runtime: props.runtime.id as "claude" | "codex" | "grok",
          label,
          sharedHostAssets: shareHostAssets(),
        },
        { timeoutMs: 40_000 },
      );
      justCreatedId.set(result.profile.id);
      adding.set(false);
      newLabel.set("");
      shareHostAssets.set(false);
    } catch (error) {
      createError.set(problemText(error, host.names));
    } finally {
      creating.set(false);
    }
  }

  return (
    <>
      <If when={canCreate() && restricted()}>
        <View
          testID={`runtime-profiles-restricted-${props.runtime.id}`}
          style={{ gap: space[2] }}
        >
          <Label variant="small" weight={weight.regular}>
            {tr("Isolated accounts", "独立账号")}
          </Label>
          <Label variant="caption" tone="muted">
            {tr(
              "Uses the machine's default sign-in. Same-machine multi-account isolation is unavailable for this runtime per vendor Terms of Service.",
              "使用该机器的原生默认登录。依据厂商服务条款，此运行方式不提供同机多账号隔离。",
            )}
          </Label>
        </View>
      </If>
      <If when={canCreate() && supported()}>
        <View
          testID={`runtime-profiles-section-${props.runtime.id}`}
          style={{ gap: space[8] }}
        >
          <View style={{ ...row, gap: space[8] }}>
            <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
              <Label variant="small" weight={weight.regular}>
                {tr("Isolated accounts", "独立账号")}
              </Label>
              <Label variant="caption" tone="muted">
                {tr(
                  "The primary account above uses the host's native directory. Additional accounts run in separate isolated directories on this machine.",
                  "上方默认账号沿用宿主原生配置目录；可在此新增独立的隔离账号，互不干扰凭证与额度。",
                )}
              </Label>
            </View>
            <If when={!adding()}>
              <Button
                testID={`runtime-profiles-add-${props.runtime.id}`}
                label={tr("Add account", "新增账号")}
                icon="plus"
                tone="plain"
                size={props.phone ? control.md : control.sm}
                onPress={() => {
                  createError.set("");
                  adding.set(true);
                }}
              />
            </If>
          </View>
          <If when={adding()}>
            <View
              style={{
                gap: space[8],
                padding: space[12],
                borderWidth: border.hair,
                borderColor: c().border,
                borderRadius: radius.md,
                backgroundColor: c().canvas,
              }}
            >
              <Field
                label={tr("Account name", "账号名称")}
                placeholder={tr(
                  "e.g. Work or Personal",
                  "例如：工作账号、个人账号",
                )}
                value={newLabel()}
                onChange={newLabel.set}
                maxLength={RUNTIME_PROFILE_MAX_LABEL}
                onSubmit={() => void createProfile()}
              />
              <View style={{ ...row, gap: space[12] }}>
                <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
                  <Label variant="small">
                    {tr(
                      "Share host skills & instructions (read-only)",
                      "只读共享宿主技能与指令",
                    )}
                  </Label>
                  <Label variant="caption" tone="muted">
                    {tr(
                      "Optional. Links only allowlisted skills and CLAUDE.md / AGENTS.md.",
                      "可选，默认关闭。仅链接白名单技能与 CLAUDE.md / AGENTS.md，不共享凭证或历史。",
                    )}
                  </Label>
                </View>
                <ToggleSwitch
                  label={tr(
                    "Share host skills & instructions (read-only)",
                    "只读共享宿主技能与指令",
                  )}
                  checked={shareHostAssets()}
                  disabled={creating()}
                  onChange={shareHostAssets.set}
                />
              </View>
              <Label variant="caption" tone="muted">
                {tr(
                  "Use isolated accounts to keep distinct accounts separate; do not share accounts or circumvent plan usage limits.",
                  "独立账号仅用于在同一台机器上区分不同个人/工作账号，请勿用于共享账号或规避订阅额度限制。",
                )}
              </Label>
              <If when={createError()}>
                <Selectable>
                  <Label variant="small" tone="warning">
                    {createError()}
                  </Label>
                </Selectable>
              </If>
              <View
                style={{ ...row, justifyContent: "flex-end", gap: space[8] }}
              >
                <Button
                  label={uiText("cancel")}
                  tone="ghost"
                  size={control.sm}
                  disabled={creating()}
                  onPress={() => {
                    adding.set(false);
                    newLabel.set("");
                    shareHostAssets.set(false);
                    createError.set("");
                  }}
                />
                <Button
                  testID={`runtime-profiles-create-submit-${props.runtime.id}`}
                  label={tr("Create account", "创建账号")}
                  tone="primary"
                  size={control.sm}
                  busy={creating()}
                  disabled={!newLabel().trim()}
                  onPress={() => void createProfile()}
                />
              </View>
            </View>
          </If>
          <Each of={profiles()} key={(profile) => profile.id}>
            {(profile) => (
              <ProfileItem
                listing={props.listing}
                machine={props.machine}
                runtime={props.runtime}
                profile={profile()}
                phone={props.phone}
                initialOpen={justCreatedId() === profile().id}
              />
            )}
          </Each>
        </View>
      </If>
    </>
  );
}
