/**
 * MCP servers: the host's catalog. Add a command or a URL, tick the agents, sign a URL in once.
 * Tokens and header values are not shown.
 */
import type {
  AgentView,
  McpResults,
  McpServerView,
  McpTransport,
} from "@eta/client-contracts";
import type { Layout } from "../../../components";
import { openUrl, signal, View, windowSize } from "nsh";
import { SmoothScroll } from "../../../components/smooth-scroll";
import { grow } from "../../../components/theme";
import { showToast } from "../../../components/toast";
import { icon, space, weight } from "../../../components/tokens";
import { uiText, useText } from "../../../i18n";
import { problemDetail } from "../../../services/problem-text";
import { follow, useHost } from "../../../services/host";
import { useLoadState } from "../../../services/load-status";
import {
  Button,
  CheckControl,
  ConfirmDialog,
  dialogWidth,
  Empty,
  Field,
  Header,
  Label,
  LayoutSelect,
  Modal,
  SettingCell,
  SettingGroup,
  SettingRow,
  settingFieldStyle,
  ToggleSwitch,
} from "../../../ui";
import { emptyStyle, SectionHeader } from "../section";

const transports = ["stdio", "http", "sse"] as const;

const transportLabel = {
  stdio: "mcpStdio",
  http: "mcpHttp",
  sse: "mcpSse",
} as const satisfies Record<McpTransport, string>;

function linesOf(text: string): string[] {
  return text
    .split(/[,\n]/)
    .map((item) => item.trim())
    .filter((item) => item !== "");
}

function recordOf(
  text: string,
  sep: string,
): Record<string, string> | undefined {
  const lines = text
    .split("\n")
    .map((item) => item.trim())
    .filter((item) => item !== "");
  if (lines.length === 0) return undefined;
  const out: Record<string, string> = {};
  for (const line of lines) {
    const at = line.indexOf(sep);
    if (at <= 0) throw new Error(line);
    out[line.slice(0, at).trim()] = line.slice(at + sep.length).trim();
  }
  return out;
}

function authLabel(auth: McpServerView["auth"]): string {
  if (auth === "signed_in") return uiText("mcpSignedIn");
  if (auth === "needs_login") return uiText("mcpNeedsSignIn");
  return uiText("mcpNoSignIn");
}

export function McpSettings(props: { layout: Layout; onBack: () => void }) {
  const host = useHost();
  const text = useText();
  follow(() => (host.can("mcp.add") ? "mcp" : undefined));
  const phone = () => props.layout === "phone";
  const adding = signal(false);
  const editing = signal<McpServerView | undefined>();
  const removing = signal<McpServerView | undefined>();
  const servers = () => host.list<McpServerView>("mcp");
  const load = useLoadState({ targets: () => ["mcp"] });
  const agents = () => host.list<AgentView>("agents");

  return (
    <View style={grow}>
      <Header
        title={text("mcpServers")}
        onBack={phone() ? props.onBack : undefined}
      />
      <SmoothScroll style={grow}>
        <View style={{ paddingBottom: space[24] }}>
          <SectionHeader
            title={text("mcpServers")}
            count={servers().length || undefined}
            description={uiText("mcpServersHint")}
          />
          <If
            when={servers().length === 0}
            else={
              <SettingGroup>
                <Each of={servers()} key={(item) => item.id}>
                  {(item) => (
                    <SettingCell>
                      <ServerRow
                        item={item()}
                        agents={agents()}
                        onEnabled={(enabled) =>
                          void host
                            .call("mcp", "update", { id: item().id, enabled })
                            .catch((error: unknown) =>
                              showToast({ title: problemDetail(error) }),
                            )
                        }
                        onEdit={() => editing.set(item())}
                      />
                    </SettingCell>
                  )}
                </Each>
              </SettingGroup>
            }
          >
            <View style={emptyStyle}>
              <Empty
                title={
                  load.shown() === "error"
                    ? uiText("mcpDidNotLoad")
                    : uiText("mcpEmptyTitle")
                }
                description={
                  load.shown() === "error" ? load.why() : uiText("mcpEmptyHint")
                }
              />
            </View>
          </If>
          <View style={{ paddingHorizontal: space[16] }}>
            <Button
              label={uiText("mcpAdd")}
              tone="primary"
              disabled={!host.can("mcp.add")}
              onPress={() => adding.set(true)}
            />
          </View>
        </View>
      </SmoothScroll>
      <If when={adding()}>
        <ServerForm
          phone={phone()}
          agents={agents()}
          onClose={() => adding.set(false)}
        />
      </If>
      <If when={editing()}>
        {(item) => (
          <ServerForm
            phone={phone()}
            agents={agents()}
            existing={item()}
            onClose={() => editing.set(undefined)}
            onRemove={() => {
              removing.set(item());
              editing.set(undefined);
            }}
          />
        )}
      </If>
      <If when={removing()}>
        {(item) => (
          <ConfirmDialog
            title={uiText("mcpRemoveTitle", { name: item().name })}
            description={uiText("mcpRemoveBody")}
            confirmLabel={uiText("mcpRemove")}
            tone="danger"
            phone={phone()}
            onConfirm={() => {
              const id = item().id;
              removing.set(undefined);
              void host
                .call("mcp", "remove", { id })
                .catch((error: unknown) =>
                  showToast({ title: problemDetail(error) }),
                );
            }}
            onClose={() => removing.set(undefined)}
          />
        )}
      </If>
    </View>
  );
}

function ServerRow(props: {
  item: McpServerView;
  agents: AgentView[];
  onEnabled: (enabled: boolean) => void;
  onEdit: () => void;
}) {
  const names = props.item.agents
    .map((id) => props.agents.find((agent) => agent.id === id)?.name ?? id)
    .join(", ");
  const where =
    props.item.transport === "stdio"
      ? (props.item.command ?? "")
      : (props.item.url ?? "");
  return (
    <View style={{ padding: space[16], gap: space[8] }}>
      <View
        style={{ flexDirection: "row", gap: space[8], alignItems: "center" }}
      >
        <Label weight={weight.medium} style={{ flex: 1 }} lines={1}>
          {props.item.name}
        </Label>
        <ToggleSwitch
          label={uiText("mcpEnabled")}
          checked={props.item.enabled}
          compact
          onChange={props.onEnabled}
        />
      </View>
      <Label tone="muted" lines={1}>
        {[
          uiText(transportLabel[props.item.transport]),
          where,
          names,
          authLabel(props.item.auth),
        ]
          .filter(Boolean)
          .join(" · ")}
      </Label>
      <Button label={uiText("mcpEdit")} onPress={props.onEdit} />
    </View>
  );
}

function ServerForm(props: {
  phone: boolean;
  agents: AgentView[];
  existing?: McpServerView;
  onClose: () => void;
  onRemove?: () => void;
}) {
  const host = useHost();
  const existing = props.existing;
  const name = signal(existing?.name ?? "");
  const transport = signal<McpTransport>(existing?.transport ?? "stdio");
  const command = signal(existing?.command ?? "");
  const args = signal(existing?.args.join(" ") ?? "");
  const envText = signal("");
  const url = signal(existing?.url ?? "");
  const headerText = signal("");
  const enabled = signal(existing?.enabled ?? true);
  const direct = signal(existing?.direct ?? false);
  const picked = signal<string[]>(existing?.agents ?? []);
  const disabledTools = signal(existing?.disabledTools.join("\n") ?? "");
  const saving = signal(false);
  const callback = signal("");
  const login = signal<McpResults["login"] | undefined>();
  const formHeight = () =>
    Math.min(dialogWidth.lg, windowSize().height - space[64] * 2);

  function toggleAgent(id: string, on: boolean) {
    picked.set(on ? [...picked(), id] : picked().filter((one) => one !== id));
  }

  async function save() {
    if (saving()) return;
    saving.set(true);
    try {
      const stdio = transport() === "stdio";
      const env = stdio ? recordOf(envText(), "=") : undefined;
      const headers = stdio ? undefined : recordOf(headerText(), ":");
      const body = {
        name: name().trim(),
        transport: transport(),
        enabled: enabled(),
        direct: stdio && direct(),
        agents: picked(),
        disabledTools: linesOf(disabledTools()),
        ...(stdio
          ? {
              command: command().trim(),
              args: args().trim() === "" ? [] : args().trim().split(/\s+/),
              url: null,
              ...(env === undefined ? {} : { env }),
            }
          : {
              url: url().trim(),
              command: null,
              ...(headers === undefined ? {} : { headers }),
            }),
      };
      if (existing)
        await host.call("mcp", "update", { id: existing.id, ...body });
      else await host.call("mcp", "add", body);
      props.onClose();
    } catch (error) {
      showToast({ title: problemDetail(error) });
    } finally {
      saving.set(false);
    }
  }

  return (
    <Modal
      title={uiText(existing ? "mcpEdit" : "mcpAdd")}
      phone={props.phone}
      onClose={props.onClose}
    >
      <SmoothScroll style={{ maxHeight: formHeight() }}>
        <View style={{ gap: space[12], padding: space[16] }}>
          <Label variant="small" tone="muted">
            {uiText("mcpSecretsHint")}
          </Label>
          <Field
            label={uiText("mcpName")}
            value={name()}
            onChange={(value) => name.set(value)}
          />
          <SettingRow name={uiText("mcpTransport")} wide>
            <LayoutSelect
              accessibilityLabel={uiText("mcpTransport")}
              value={transport()}
              items={transports.map((id) => ({
                value: id,
                title: uiText(transportLabel[id]),
              }))}
              onChange={(event) => {
                const next = event.value as McpTransport;
                transport.set(next);
                if (next !== "stdio") direct.set(false);
              }}
              style={settingFieldStyle()}
            />
          </SettingRow>
          <If
            when={transport() === "stdio"}
            else={
              <>
                <Field
                  label={uiText("mcpUrl")}
                  value={url()}
                  onChange={(value) => url.set(value)}
                />
                <Field
                  label={uiText("mcpHeaders")}
                  value={headerText()}
                  placeholder={uiText("mcpKeepSaved")}
                  multiline
                  onChange={(value) => headerText.set(value)}
                />
                <If when={existing?.headerNames.length}>
                  <Label variant="small" tone="muted">
                    {uiText("mcpHeadersKept")}
                  </Label>
                </If>
              </>
            }
          >
            <Field
              label={uiText("mcpCommand")}
              value={command()}
              onChange={(value) => command.set(value)}
            />
            <Field
              label={uiText("mcpArgs")}
              value={args()}
              onChange={(value) => args.set(value)}
            />
            <Field
              label={uiText("mcpEnv")}
              value={envText()}
              placeholder={uiText("mcpKeepSaved")}
              multiline
              onChange={(value) => envText.set(value)}
            />
            <If when={existing?.hasEnv}>
              <Label variant="small" tone="muted">
                {uiText("mcpEnvKept")}
              </Label>
            </If>
            <SettingRow
              name={uiText("mcpDirect")}
              hint={uiText("mcpDirectHint")}
            >
              <ToggleSwitch
                label={uiText("mcpDirect")}
                checked={direct()}
                onChange={(value) => direct.set(value)}
              />
            </SettingRow>
          </If>
          <SettingRow name={uiText("mcpEnabled")}>
            <ToggleSwitch
              label={uiText("mcpEnabled")}
              checked={enabled()}
              onChange={(value) => enabled.set(value)}
            />
          </SettingRow>
          <Label>{uiText("mcpAgents")}</Label>
          <Each of={props.agents} key={(agent) => agent.id}>
            {(agent) => (
              <CheckControl
                label={agent().name}
                checked={picked().includes(agent().id)}
                size={icon.md}
                onChange={(value) => toggleAgent(agent().id, value)}
              >
                <Label>{agent().name}</Label>
              </CheckControl>
            )}
          </Each>
          <Field
            label={uiText("mcpDisabledTools")}
            value={disabledTools()}
            multiline
            onChange={(value) => disabledTools.set(value)}
          />
          <If when={existing && existing.transport !== "stdio"}>
            <Label
              tone={existing?.auth === "needs_login" ? "warning" : "muted"}
            >
              {authLabel(existing?.auth ?? "none")}
            </Label>
            <If when={existing?.auth !== "signed_in" && host.can("mcp.login")}>
              <Button
                label={uiText("finishSignIn")}
                onPress={() => {
                  const id = existing?.id;
                  if (id === undefined) return;
                  void host
                    .call("mcp", "login", { id })
                    .then((result) => {
                      login.set(result);
                      openUrl(result.authorizationUrl);
                    })
                    .catch((error: unknown) =>
                      showToast({ title: problemDetail(error) }),
                    );
                }}
              />
            </If>
            <If when={login()}>
              <Field
                label={uiText("callbackUrl")}
                value={callback()}
                onChange={(value) => callback.set(value)}
              />
              <Button
                label={uiText("finishSignIn")}
                onPress={() => {
                  const id = existing?.id;
                  if (id === undefined) return;
                  void host
                    .call("mcp", "completeLogin", {
                      id,
                      callback: callback().trim(),
                    })
                    .then(() => {
                      login.set(undefined);
                      callback.set("");
                    })
                    .catch((error: unknown) =>
                      showToast({ title: problemDetail(error) }),
                    );
                }}
              />
            </If>
            <If when={existing?.auth === "signed_in" && host.can("mcp.logout")}>
              <Button
                label={uiText("signOut")}
                onPress={() => {
                  const id = existing?.id;
                  if (id === undefined) return;
                  void host
                    .call("mcp", "logout", { id })
                    .catch((error: unknown) =>
                      showToast({ title: problemDetail(error) }),
                    );
                }}
              />
            </If>
          </If>
          <View
            style={{
              flexDirection: "row",
              gap: space[8],
              justifyContent: "flex-end",
            }}
          >
            <If when={props.onRemove !== undefined}>
              <Button
                label={uiText("mcpRemove")}
                onPress={() => props.onRemove?.()}
              />
            </If>
            <Button
              label={uiText("mcpSave")}
              tone="primary"
              disabled={saving()}
              onPress={() => void save()}
            />
          </View>
        </View>
      </SmoothScroll>
    </Modal>
  );
}
