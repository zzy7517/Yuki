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
import { effect, signal, View, type JSX } from "nsh";
import { localizedText as tr, uiText } from "../../../i18n";
import { useFeatures } from "../../../services/features";
import { useHost } from "../../../services/host";
import { problemText } from "../../../services/problem-text";
import {
  Badge,
  Button,
  ConfirmDialog,
  Field,
  Icon,
  Label,
  Selectable,
  ToggleSwitch,
  border,
  colors,
  control,
  icon,
  radius,
  row,
  space,
  weight,
} from "../../../ui";
import { AccountParts } from "./account-parts";
import { RuntimeAuthFlow, type RuntimeListing } from "./auth-flow";

const sharedAssetsLabel = (): string =>
  tr("Share host skills & instructions (read-only)", "只读共享宿主技能与指令");

function SharedAssetsRow(props: {
  checked: boolean;
  disabled: boolean;
  borderTop?: boolean;
  onChange: (next: boolean) => void;
}): JSX.Element {
  const c = colors();
  return (
    <View
      style={{
        ...row,
        gap: space[12],
        ...(props.borderTop === true
          ? {
              paddingTop: space[8],
              borderTopWidth: border.hair,
              borderColor: c().border,
            }
          : {}),
      }}
    >
      <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
        <Label variant="small">{sharedAssetsLabel()}</Label>
        <Label variant="caption" tone="muted">
          {tr(
            "Syncs read-only copies of allowlisted skills and instruction files (CLAUDE.md / AGENTS.md) only. Never shares credentials, settings, or history",
            "仅同步白名单内宿主 skills 与指令文件（CLAUDE.md / AGENTS.md）的只读副本，绝不共享凭证、设置或历史会话",
          )}
        </Label>
      </View>
      <ToggleSwitch
        label={sharedAssetsLabel()}
        checked={props.checked}
        disabled={props.disabled}
        onChange={props.onChange}
      />
    </View>
  );
}

function ProfileItem(props: {
  listing: RuntimeListing;
  machine: MachineView;
  runtime: AgentRuntimeInfo;
  profile: RuntimeProfileView;
  phone: boolean;
  expanded: boolean;
  onToggle: () => void;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const editing = signal(false);
  const labelDraft = signal(props.profile.label);
  const saving = signal(false);
  const confirmDelete = signal<"normal" | "force" | null>(null);
  const deleting = signal(false);
  const itemError = signal("");

  const cleanupState = (): "failed" | "deleting" | "unverified" | undefined =>
    props.profile.cleanupState;
  const account = (): ReturnType<RuntimeListing["account"]> =>
    props.listing.account(props.machine, props.runtime.id, props.profile.id);
  const readyAccount = (): AgentRuntimeAccount | undefined => {
    const state = account();
    return state?.state === "ready" ? state.account : undefined;
  };
  const accountError = (): string | undefined => {
    const state = account();
    return state?.state === "error" ? state.message : undefined;
  };
  const canUpdate = (): boolean =>
    host.can("runtimeProfiles.update") && cleanupState() === undefined;
  const canDelete = (): boolean => host.can("runtimeProfiles.delete");

  effect(() => {
    if (props.expanded && cleanupState() === undefined) {
      props.listing.loadAccount(
        props.machine,
        props.runtime.id,
        false,
        props.profile.id,
      );
    }
  });

  async function saveLabel(): Promise<void> {
    const next = labelDraft().trim();
    if (next === "" || saving()) {
      return;
    }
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

  async function toggleSharedAssets(next: boolean): Promise<void> {
    if (saving()) {
      return;
    }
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

  async function removeProfile(force: boolean): Promise<void> {
    if (deleting()) {
      return;
    }
    deleting.set(true);
    itemError.set("");
    try {
      const result = await host.call<RuntimeProfileResults["delete"]>(
        "runtimeProfiles",
        "delete",
        { profileId: props.profile.id, ...(force ? { force: true } : {}) },
        { timeoutMs: 65_000, blocksHeartbeat: props.machine.kind === "ssh" },
      );
      confirmDelete.set(null);
      if (!result.credentialsCleared && !force) {
        itemError.set(
          result.cleanupStatus === "unverified"
            ? tr(
                "Could not verify credential sign-out (runtime unavailable). Account is disabled; retry after restoring the CLI or force delete",
                "未能确认凭证已退出（运行方式不可用）。账号已停用，可在恢复 CLI 后重试删除，或强制移除",
              )
            : tr(
                "Sign-out failed and system credentials may remain. Retry delete or force remove",
                "退出登录失败，系统凭证可能仍有残留。请重试删除或强制移除",
              ),
        );
      }
    } catch (error) {
      itemError.set(problemText(error, host.names));
    } finally {
      deleting.set(false);
    }
  }

  return (
    <View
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
        accessibilityLabel={props.profile.label}
        accessibilityState={{ expanded: props.expanded }}
        onPress={props.onToggle}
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
        <Icon
          name={props.expanded ? "down" : "right"}
          size={icon.sm}
          tone="muted"
        />
        <Label
          variant="small"
          weight={weight.medium}
          lines={1}
          style={{ flex: 1, minWidth: 0 }}
        >
          {props.profile.label}
        </Label>
        <If when={cleanupState()}>
          {(state) => (
            <Badge
              label={
                state() === "deleting"
                  ? tr("Removing…", "删除中…")
                  : tr("Cleanup pending", "清理未完成")
              }
            />
          )}
        </If>
        <If
          when={cleanupState() === undefined && props.profile.sharedHostAssets}
        >
          <Badge label={tr("Shared skills", "共享宿主技能")} />
        </If>
        <If
          when={
            cleanupState() === undefined &&
            readyAccount()?.auth?.kind !== "unknown"
              ? readyAccount()?.auth
              : undefined
          }
        >
          {(auth) => (
            <Label
              variant="caption"
              tone={auth().kind === "logged_in" ? "green" : "warning"}
            >
              {auth().kind === "logged_in"
                ? uiText("runtimeSignedIn")
                : uiText("runtimeSignedOut")}
            </Label>
          )}
        </If>
      </View>
      <If when={props.expanded}>
        <View
          style={{
            gap: space[8],
            paddingHorizontal: space[12],
            paddingVertical: space[12],
            borderTopWidth: border.hair,
            borderColor: c().border,
          }}
        >
          <If
            when={cleanupState() === undefined}
            else={
              <View style={{ gap: space[8] }}>
                <Label variant="small" tone="warning">
                  {cleanupState() === "unverified"
                    ? tr(
                        "Account is disabled because native sign-out could not be verified. Retry delete once the runtime CLI is available, or force delete to discard local files",
                        "账号已停用：未能确认原生凭证已退出。请在运行方式 CLI 恢复后重试删除，或强制删除本地目录",
                      )
                    : tr(
                        "Account is disabled after an incomplete sign-out. Retry delete to clear system credentials, or force delete to discard local files",
                        "账号已停用：上次退出登录未完成。请重试删除以清理系统凭证，或强制删除本地目录",
                      )}
                </Label>
                <If when={canDelete()}>
                  <View style={{ ...row, flexWrap: "wrap", gap: space[8] }}>
                    <Button
                      label={tr("Retry delete", "重试删除")}
                      tone="plain"
                      size={control.sm}
                      busy={deleting()}
                      onPress={() => void removeProfile(false)}
                    />
                    <Button
                      label={tr("Force delete", "强制删除")}
                      tone="ghost"
                      size={control.sm}
                      labelTone="muted"
                      disabled={deleting()}
                      onPress={() => {
                        itemError.set("");
                        confirmDelete.set("force");
                      }}
                    />
                  </View>
                </If>
              </View>
            }
          >
            <If when={account()}>
              <If
                when={readyAccount()}
                else={
                  <Selectable>
                    <Label variant="small" tone="muted">
                      {accountError() ?? uiText("modelReadLoading")}
                    </Label>
                  </Selectable>
                }
              >
                {(ready) => (
                  <>
                    <AccountParts
                      runtime={props.runtime}
                      machine={props.machine}
                      account={ready()}
                      isolatedProfile
                    />
                    <RuntimeAuthFlow
                      listing={props.listing}
                      machine={props.machine}
                      runtime={props.runtime.id}
                      runtimeLabel={props.runtime.label}
                      account={ready()}
                      phone={props.phone}
                      profileId={props.profile.id}
                      profileLabel={props.profile.label}
                    />
                  </>
                )}
              </If>
            </If>
            <If when={canUpdate()}>
              <SharedAssetsRow
                checked={props.profile.sharedHostAssets}
                disabled={saving()}
                borderTop
                onChange={(next) => void toggleSharedAssets(next)}
              />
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
                  disabled={labelDraft().trim() === ""}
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
                      confirmDelete.set("normal");
                    }}
                  />
                </If>
              </View>
            </If>
          </If>
          <If when={itemError() !== "" && confirmDelete() === null}>
            <Selectable>
              <Label variant="small" tone="warning">
                {itemError()}
              </Label>
            </Selectable>
          </If>
        </View>
      </If>
      <If when={confirmDelete()}>
        {(mode) => (
          <ConfirmDialog
            title={
              mode() === "force"
                ? tr("Force delete isolated account?", "强制删除独立账号？")
                : tr("Delete isolated account?", "删除独立账号？")
            }
            description={
              mode() === "force"
                ? tr(
                    `Remove "${props.profile.label}" and wipe its local directory without verified sign-out? System keychain credentials may remain until cleared manually`,
                    `强制删除「${props.profile.label}」并清除本地目录？系统钥匙串中的残留凭证可能需要手动清理，历史聊天与任务记录会保留`,
                  )
                : tr(
                    `Remove "${props.profile.label}"? Yuki will sign it out and clear its isolated directory. Past chats and task history stay intact`,
                    `删除「${props.profile.label}」？系统将尝试退出登录并清理该账号的隔离配置目录，历史聊天与任务记录会完整保留`,
                  )
            }
            confirmLabel={
              mode() === "force"
                ? tr("Force delete", "强制删除")
                : tr("Delete account", "删除账号")
            }
            tone="danger"
            phone={props.phone}
            busy={deleting()}
            error={itemError() === "" ? undefined : itemError()}
            modalFocus
            onConfirm={() => void removeProfile(mode() === "force")}
            onClose={() => {
              if (!deleting()) {
                confirmDelete.set(null);
              }
            }}
          />
        )}
      </If>
    </View>
  );
}

/**
 * Isolated multi-account management section rendered inside RuntimeConnectionDialog.
 */
export function RuntimeProfilesSection(props: {
  listing: RuntimeListing;
  machine: MachineView;
  runtime: AgentRuntimeInfo;
  phone: boolean;
}): JSX.Element {
  const host = useHost();
  const features = useFeatures();
  const c = colors();
  const adding = signal(false);
  const newLabel = signal("");
  const shareHostAssets = signal(false);
  const creating = signal(false);
  const createError = signal("");
  const expandedId = signal<string | undefined>();

  const hasFeature = (): boolean => features.runtimeProfiles();
  const canCreate = (): boolean => host.can("runtimeProfiles.create");
  const supported = (): boolean => isIsolatedProfileRuntime(props.runtime.id);
  const restricted = (): boolean =>
    isMultiAccountRestrictedRuntime(props.runtime.id);
  const profiles = (): RuntimeProfileView[] =>
    props.listing.profiles(props.machine, props.runtime.id);

  async function createProfile(): Promise<void> {
    const profileLabel = newLabel().trim();
    const runtimeId = props.runtime.id;
    if (
      profileLabel === "" ||
      creating() ||
      !isIsolatedProfileRuntime(runtimeId)
    ) {
      return;
    }
    creating.set(true);
    createError.set("");
    try {
      const result = await host.call<RuntimeProfileResults["create"]>(
        "runtimeProfiles",
        "create",
        {
          machineId: props.machine.id,
          runtime: runtimeId,
          label: profileLabel,
          sharedHostAssets: shareHostAssets(),
        },
        { timeoutMs: 40_000, blocksHeartbeat: props.machine.kind === "ssh" },
      );
      expandedId.set(result.profile.id);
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
      <If when={hasFeature() && restricted()}>
        <View style={{ gap: space[2] }}>
          <Label variant="small" weight={weight.medium}>
            {tr("Isolated accounts", "独立账号")}
          </Label>
          <Label variant="caption" tone="muted">
            {tr(
              "Uses the machine's default sign-in. Same-machine multi-account isolation is unavailable for this runtime per vendor Terms of Service",
              "使用该机器的原生默认登录。依据厂商服务条款，此运行方式不提供同机多账号隔离",
            )}
          </Label>
        </View>
      </If>
      <If when={hasFeature() && supported()}>
        <View style={{ gap: space[8] }}>
          <View style={{ ...row, gap: space[8] }}>
            <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
              <Label variant="small" weight={weight.medium}>
                {tr("Isolated accounts", "独立账号")}
              </Label>
              <Label variant="caption" tone="muted">
                {tr(
                  "The primary account above uses the host's native directory. Additional accounts run in separate isolated directories on this machine",
                  "上方默认账号沿用宿主原生配置目录；可在此新增独立的隔离账号，互不干扰凭证与额度",
                )}
              </Label>
            </View>
            <If when={canCreate() && !adding()}>
              <Button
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
              <SharedAssetsRow
                checked={shareHostAssets()}
                disabled={creating()}
                onChange={shareHostAssets.set}
              />
              <If when={createError() !== ""}>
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
                  label={tr("Create account", "创建账号")}
                  tone="primary"
                  size={control.sm}
                  busy={creating()}
                  disabled={newLabel().trim() === ""}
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
                expanded={expandedId() === profile().id}
                onToggle={() => {
                  expandedId.set(
                    expandedId() === profile().id ? undefined : profile().id,
                  );
                }}
              />
            )}
          </Each>
        </View>
      </If>
    </>
  );
}
