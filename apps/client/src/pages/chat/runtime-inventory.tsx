import type {
  InventoryKind,
  InventoryItem,
  RuntimeList,
} from "@eta/client-contracts";
import { signal, View } from "nsh";
import { Button, Field, Label, row } from "../../components";
import { control, space } from "../../components/tokens";
import { localizedText as t } from "../../i18n";
import { useHost } from "../../services/host";

const lists: InventoryKind[] = ["commands", "skills", "mcpServers", "tools"];
function title(kind: InventoryKind) {
  switch (kind) {
    case "commands":
      return t("Commands", "命令");
    case "skills":
      return "Skills";
    case "mcpServers":
      return t("MCP servers", "MCP 服务");
    case "tools":
      return t("Tools", "工具");
  }
}
function details(item: InventoryItem, kind: InventoryKind) {
  return [
    item.argumentHint,
    item.aliases?.join(", "),
    item.scope,
    item.plugin,
    item.source,
    item.status,
    item.authStatus,
    item.mcpServerId,
    item.toolCount === undefined
      ? ""
      : item.toolCount + " " + t("tools", "个工具"),
    item.enabled === false
      ? t("Disabled", "已禁用")
      : item.enabled
        ? t("Enabled", "已启用")
        : "",
    item.active === false
      ? t("Inactive", "未激活")
      : item.active
        ? t("Active", "已激活")
        : "",
    item.loaded === false
      ? t("Unloaded", "未加载")
      : item.loaded
        ? t("Loaded", "已加载")
        : "",
    kind === "skills"
      ? item.userInvocable === false
        ? t("No manual invocation", "不可手动调用")
        : item.userInvocable
          ? t("Manual invocation", "可手动调用")
          : t("Manual invocation unknown", "手动调用权限未知")
      : "",
    item.disableModelInvocation === true
      ? t("Model invocation disabled", "禁止模型调用")
      : item.disableModelInvocation === false
        ? t("Model invocation allowed", "允许模型调用")
        : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

export function RuntimeInventory(props: {
  agentId: string;
  projectId: string;
}) {
  const host = useHost();
  const expanded = signal("");
  const selected = signal<InventoryKind | undefined>(undefined);
  const result = signal<RuntimeList | undefined>(undefined);
  const search = signal("");
  const limit = signal(20);
  const key = () =>
    JSON.stringify([
      props.agentId,
      props.projectId,
      host.agent(props.agentId)?.runtime,
    ]);
  const scope = signal("");
  let token = 0;
  function ask(kind: InventoryKind) {
    const id = ++token;
    const current = key();
    scope.set(current);
    selected.set(kind);
    result.set(undefined);
    search.set("");
    limit.set(20);
    void host
      .call<RuntimeList>(
        "conversations",
        "inventory",
        { agentId: props.agentId, projectId: props.projectId, kind },
        { timeoutMs: 125000 },
      )
      .then((value) => {
        if (id === token && current === key()) result.set(value);
      })
      .catch(() => {
        if (id === token && current === key())
          result.set({ kind: "unavailable", code: "query_failed" });
      });
  }
  const chosen = () => (scope() === key() ? selected() : undefined);
  const matches = () => {
    const list = result();
    const filter = search().trim().toLowerCase();
    return list?.kind === "ok"
      ? list.items.filter((i) =>
          [i.name, i.path, i.description, i.source, i.plugin]
            .join(" ")
            .toLowerCase()
            .includes(filter),
        )
      : [];
  };
  const summary = () => {
    const list = result();
    if (!list) return t("Reading…", "读取中…");
    if (list.kind === "unsupported")
      return t(
        "This runtime cannot list these items.",
        "该运行时不支持此查询。",
      );
    if (list.kind !== "ok")
      return t("Could not read this list", "读取失败") + " · " + list.code;
    return [
      list.items.length + " " + t("items", "项"),
      list.partial ? t("Incomplete result", "结果不完整") : "",
      list.view === "mcp-only" ? t("MCP tools only", "仅 MCP 工具") : "",
    ]
      .filter(Boolean)
      .join(" · ");
  };
  return (
    <If when={host.can("conversations.inventory")}>
      <View style={{ gap: space[4], paddingVertical: space[4] }}>
        <Button
          size={control.sm}
          tone="ghost"
          labelVariant="caption"
          label={t("Workspace capabilities", "查看项目可用功能")}
          onPress={() => {
            token++;
            selected.set(undefined);
            result.set(undefined);
            expanded.set(expanded() === key() ? "" : key());
          }}
        />
        <If when={expanded() === key()}>
          <View style={{ ...row, flexWrap: "wrap", gap: space[4] }}>
            <Each of={lists}>
              {(kind) => (
                <Button
                  size={control.sm}
                  tone={chosen() === kind() ? "primary" : "ghost"}
                  label={title(kind())}
                  onPress={() => ask(kind())}
                />
              )}
            </Each>
          </View>
          <If when={chosen()}>
            {(kind) => (
              <View style={{ gap: space[4] }}>
                <View style={{ ...row, gap: space[4] }}>
                  <Label variant="small" style={{ flex: 1 }}>
                    {summary()}
                  </Label>
                  <Button
                    size={control.sm}
                    tone="ghost"
                    label={t("Refresh", "刷新")}
                    onPress={() => ask(kind())}
                  />
                  <Button
                    size={control.sm}
                    tone="ghost"
                    label={t("Hide", "收起")}
                    onPress={() => {
                      token++;
                      selected.set(undefined);
                    }}
                  />
                </View>
                <If when={result()?.kind === "ok"}>
                  <Field
                    label={t("Filter by name or path", "搜索名称或路径")}
                    value={search()}
                    onChange={search.set}
                  />
                  <Each of={matches().slice(0, limit())}>
                    {(item) => (
                      <View
                        style={{ gap: space[2], paddingVertical: space[4] }}
                      >
                        <Label variant="small">
                          {(kind() === "commands" ? "/" : "") + item().name}
                        </Label>
                        <If when={item().description}>
                          {(desc) => <Label variant="caption">{desc()}</Label>}
                        </If>
                        <If when={details(item(), kind())}>
                          {(line) => (
                            <Label variant="caption" tone="muted">
                              {line()}
                            </Label>
                          )}
                        </If>
                        <If when={item().path}>
                          {(path) => (
                            <Label variant="caption" tone="muted">
                              {path()}
                            </Label>
                          )}
                        </If>
                      </View>
                    )}
                  </Each>
                  <If when={matches().length > limit()}>
                    <Button
                      size={control.sm}
                      tone="ghost"
                      label={t("Show more", "显示更多")}
                      onPress={() => limit.set(limit() + 20)}
                    />
                  </If>
                </If>
              </View>
            )}
          </If>
        </If>
      </View>
    </If>
  );
}
