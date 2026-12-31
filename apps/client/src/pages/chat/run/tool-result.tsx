import { DataTable } from "../../../ui/data-table";
import {
  Fonts as useFonts,
  monoFontFamily,
  textFaces,
} from "../../../ui/theme";
import {
  colors,
  focusRing,
  Icon,
  Label,
  row,
  control,
  icon,
  space,
  weight,
  Badge,
  CopyButton,
  Disclosure,
  Selectable,
  ActionLink,
} from "../../../ui";
import { type ToolBlock, commandOf } from "@yuki/client-contracts";
import { fullOutputOf } from "@yuki/client-contracts/tool-shape";

import { computed, openUrl, Scroll, View, type JSX } from "nsh";

import { uiText } from "../../../i18n";

import { toolKind } from "./run-timing";
import { serialize, ToolInput, ToolOutput } from "./tool-code";

type Fields = Record<string, unknown>;
function fields(value: unknown): value is Fields {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function string(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
function webUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^https?:\/\//iu.test(value)) {
    return undefined;
  }
  try {
    const url = new URL(value);
    return url.hostname && !url.username && !url.password
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}

export function toolIcon(
  tool: ToolBlock,
  name: string,
): "file" | "terminal" | "pencil" | "plug" | "search" | "globe" | "database" {
  const data = fields(tool.details) ? tool.details : {};
  if ((tool.images?.length ?? 0) > 0 || /screenshot/iu.test(name)) {
    return "globe";
  }
  if (Boolean(data.sqlResult) || /sql/iu.test(name)) {
    return "database";
  }
  if (Boolean(data.searchResults) || /search/iu.test(name)) {
    return "search";
  }
  return (
    { read: "file", edit: "pencil", shell: "terminal", tool: "plug" } as const
  )[toolKind(name, tool.input)];
}

type SqlCell = string | number | boolean | null;
interface Table {
  columns: string[];
  rows: SqlCell[][];
  rowCount?: number;
}
function isTable(data: unknown): data is Table {
  if (!fields(data)) {
    return false;
  }
  const { columns } = data;
  return (
    Array.isArray(columns) &&
    columns.length > 0 &&
    columns.every((column) => typeof column === "string") &&
    Array.isArray(data.rows) &&
    data.rows.every(
      (line) =>
        Array.isArray(line) &&
        line.length === columns.length &&
        line.every(
          (cell) =>
            cell === null ||
            ["number", "string", "boolean"].includes(typeof cell),
        ),
    ) &&
    (data.rowCount === undefined ||
      (typeof data.rowCount === "number" &&
        Number.isSafeInteger(data.rowCount) &&
        data.rowCount >= data.rows.length))
  );
}

const previewRows = 50;
const cellWidth = 144;
const previewHeight = 208;
function SqlTable(props: { data: Table }): JSX.Element {
  const c = colors();
  const rows = computed(() => [
    props.data.columns,
    ...props.data.rows.slice(0, previewRows),
  ]);
  const fonts = useFonts();
  const type = textFaces();
  const height = (): number => type("caption").line + space[8];
  const size = (): string =>
    uiText("toolSqlSize", {
      rows: props.data.rowCount ?? props.data.rows.length,
      cols: props.data.columns.length,
    });
  // A grid has fixed-height rows. Keep wrapping for multiline and oversized text.
  const wraps = computed(() =>
    rows().some((line) =>
      line.some(
        (value) =>
          typeof value === "string" &&
          (/[\r\n]/u.test(value) ||
            value.length * type("caption").size > cellWidth - space[16]),
      ),
    ),
  );
  // Column aliases can repeat. Use the ordinal for identity and keep the SQL name as the title.
  const columns = computed(() =>
    props.data.columns.map((title, index) => ({
      key: String(index),
      title,
      width: cellWidth,
      minWidth: cellWidth,
      autoFit: true,
    })),
  );
  const cells = computed(() =>
    props.data.rows
      .slice(0, previewRows)
      .map((line) =>
        Object.fromEntries(
          line.map((value, index) => [
            String(index),
            value === null ? "NULL" : String(value),
          ]),
        ),
      ),
  );
  return (
    <View style={{ gap: space[4] }}>
      <If
        when={!wraps() && props.data.rows.length > 0}
        else={
          <Scroll horizontal>
            <Scroll style={{ maxHeight: previewHeight }}>
              <Selectable>
                <Each of={rows()} key="index">
                  {(line, index) => (
                    <View
                      style={{
                        ...row,
                        alignItems: "stretch",
                        backgroundColor:
                          index() === 0 ? c().selected : c().canvas,
                        paddingVertical: space[4],
                      }}
                    >
                      <Each of={line()} key="index">
                        {(cell) => (
                          <Label
                            mono
                            variant="caption"
                            weight={
                              index() === 0 ? weight.medium : weight.regular
                            }
                            tone={cell() === null ? "muted" : "ink"}
                            style={{
                              width: cellWidth,
                              paddingHorizontal: space[8],
                            }}
                          >
                            {cell() === null ? "NULL" : String(cell())}
                          </Label>
                        )}
                      </Each>
                    </View>
                  )}
                </Each>
              </Selectable>
            </Scroll>
          </Scroll>
        }
      >
        <DataTable
          testID="sql-preview"
          accessibilityLabel={size()}
          columns={columns()}
          data={cells()}
          rowHeader={false}
          rowSelectable={false}
          columnSelectable={false}
          cellSelectable
          cellRangeSelectable
          resizableColumns
          rowHeight={height()}
          headerHeight={height()}
          fontSize={type("caption").size}
          fontFamily={monoFontFamily(fonts())}
          style={{
            width: "100%",
            height: Math.min(previewHeight, rows().length * height()),
            borderWidth: 0,
          }}
          styles={{
            header: { backgroundColor: c().selected },
            row: { backgroundColor: c().canvas },
          }}
        />
      </If>
      <Label variant="caption" tone="muted">
        {size()}
      </Label>
      <If when={props.data.rows.length > previewRows}>
        <Label variant="caption" tone="muted">
          {uiText("toolTruncated")}
        </Label>
      </If>
    </View>
  );
}

interface Hit {
  title: string;
  url?: string;
  domain?: string;
  snippet?: string;
}
function isHit(value: unknown): value is Hit {
  return (
    fields(value) &&
    typeof value.title === "string" &&
    [value.url, value.domain, value.snippet].every(
      (field) => field === undefined || typeof field === "string",
    )
  );
}
function SearchResults(props: { hits: Hit[] }): JSX.Element {
  const c = colors();
  return (
    <View style={{ gap: space[4] }}>
      <Label variant="caption" tone="muted">
        {uiText("toolHits", { count: props.hits.length })}
      </Label>
      <Each of={props.hits.slice(0, previewRows)} key="index">
        {(hit) => {
          const url = (): string | undefined => webUrl(hit().url);
          return (
            <View style={{ gap: space[2], paddingVertical: space[4] }}>
              <If
                when={url()}
                else={
                  <Selectable>
                    <Label variant="small" weight={weight.medium}>
                      {hit().title}
                    </Label>
                  </Selectable>
                }
              >
                {(href) => (
                  <ActionLink
                    openWith="app"
                    accessibilityLabel={hit().title}
                    href={href()}
                    accessibilityDescription={href()}
                    onPress={() => void openUrl(href())}
                    focusVisibleStyle={focusRing(c(), "inset")}
                    style={{
                      ...row,
                      gap: space[4],
                      cursor: "pointer",
                      minHeight: control.sm,
                    }}
                  >
                    <Label
                      variant="small"
                      tone="blue"
                      weight={weight.medium}
                      lines={2}
                      style={{ flexShrink: 1 }}
                    >
                      {hit().title}
                    </Label>
                    <Icon name="external" size={icon.sm} tone="blue" />
                  </ActionLink>
                )}
              </If>
              <If when={url()}>
                {(href) => (
                  <Selectable>
                    <Label variant="caption" mono tone="muted" lines={1}>
                      {new URL(href()).hostname}
                    </Label>
                  </Selectable>
                )}
              </If>
              <If when={hit().snippet}>
                {(text) => (
                  <Selectable>
                    <Label variant="small" tone="muted" lines={2}>
                      {text()}
                    </Label>
                  </Selectable>
                )}
              </If>
            </View>
          );
        }}
      </Each>
      <If when={props.hits.length > previewRows}>
        <Label variant="caption" tone="muted">
          {uiText("toolTruncated")}
        </Label>
      </If>
    </View>
  );
}

const copyLabel = (): string =>
  uiText("copyBlock", { name: uiText("runOutput") });

/** Tool-specific views are derived only after expansion. Keep raw results available for copying. */
export function ToolResult(props: {
  tool: ToolBlock;
  output?: string;
  compact?: boolean;
}): JSX.Element {
  const tool = () => props.tool;
  const data = computed(() => {
    const details = tool().details;
    if (
      fields(details) &&
      (details.sqlResult ||
        details.searchResults ||
        details.rows ||
        details.results)
    ) {
      return details;
    }
    const raw = props.output;
    if (
      raw !== undefined &&
      raw !== "" &&
      raw.length <= 64_000 &&
      /^\s*[[{]/u.test(raw)
    ) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (fields(parsed)) {
          return parsed;
        }
        if (Array.isArray(parsed) && /search/iu.test(tool().name)) {
          return { searchResults: parsed };
        }
      } catch {
        /* A partial stream may not yet be JSON. */
      }
    }
    return {};
  });
  const table = computed(() => {
    const value = data().sqlResult ?? data();
    return isTable(value) ? value : undefined;
  });
  const hits = computed(() => {
    const value = data().searchResults ?? data().results;
    return Array.isArray(value) && value.every(isHit) ? value : undefined;
  });
  const exitCode = (): number | undefined => {
    const d = tool().details;
    return fields(d) &&
      typeof d.exitCode === "number" &&
      Number.isSafeInteger(d.exitCode)
      ? d.exitCode
      : undefined;
  };
  const command = (): string | undefined => commandOf(tool().input);
  const input = (): Fields => {
    const value = tool().input;
    return fields(value) ? value : {};
  };
  const query = (): string | undefined =>
    string(input().query) ?? string(input().searchQuery);
  const url = (): string | undefined => webUrl(input().url);
  const structured = (): Hit[] | Table | undefined => table() ?? hits();
  return (
    <>
      <If when={props.tool.images?.length && url()}>
        {(href) => (
          <Selectable>
            <Label variant="caption" mono lines={1} tone="muted">
              {href()}
            </Label>
          </Selectable>
        )}
      </If>
      <If
        when={
          (command() ?? "") ||
          (structured() && query()) ||
          (props.compact !== true && tool().input !== undefined)
        }
      >
        <ToolInput
          name={(command() ?? "") !== "" ? "bash" : tool().name}
          input={
            command() ?? (structured() ? query() : undefined) ?? tool().input
          }
        />
      </If>
      <If when={table()}>{(value) => <SqlTable data={value()} />}</If>
      <If when={hits()}>{(value) => <SearchResults hits={value()} />}</If>
      <If when={fullOutputOf(tool()) !== undefined}>
        <Selectable>
          <Label variant="caption" tone="muted">
            {[uiText("toolTruncated"), fullOutputOf(tool())]
              .filter(Boolean)
              .join(" · ")}
          </Label>
        </Selectable>
      </If>
      <If when={(props.output ?? "") || exitCode() !== undefined}>
        <View
          style={{ ...row, justifyContent: "space-between", gap: space[8] }}
        >
          <Badge
            size="caption"
            label={uiText("runOutput")}
            tone={tool().status === "failed" ? "red" : "neutral"}
          />
          <View style={{ flex: 1 }} />
          <If when={exitCode() !== undefined}>
            <Badge
              size="caption"
              label={uiText("toolExit", { code: exitCode() ?? 0 })}
              textTone={exitCode() === 0 ? "green" : "red"}
            />
          </If>
          <If when={props.output}>
            {(text) => (
              <CopyButton
                value={text}
                label={copyLabel()}
                tooltip={copyLabel()}
                iconOnly
                size={control.sm}
                tone="ghost"
                labelTone="muted"
              />
            )}
          </If>
        </View>
        <If when={structured() ? undefined : props.output}>
          {(text) => (
            <Scroll style={{ maxHeight: previewHeight }}>
              <Selectable>
                <ToolOutput
                  text={text()}
                  tone={props.compact === true ? "muted" : "ink"}
                />
              </Selectable>
            </Scroll>
          )}
        </If>
      </If>
    </>
  );
}

export function ToolPayload(props: { tool: ToolBlock }): JSX.Element {
  const limit = 64_000;
  return (
    <Disclosure.Root>
      <Disclosure.Trigger
        label={uiText("toolPayload")}
        style={{ minHeight: control.md }}
      />
      <Disclosure.Content>
        <PayloadBody tool={props.tool} limit={limit} />
      </Disclosure.Content>
    </Disclosure.Root>
  );
}
function PayloadBody(props: { tool: ToolBlock; limit: number }): JSX.Element {
  const text = computed(() =>
    serialize({
      input: props.tool.input,
      output: props.tool.output,
      details: props.tool.details,
    }),
  );
  return (
    <>
      <View style={{ ...row, justifyContent: "flex-end" }}>
        <If when={text().length > props.limit}>
          <Label variant="caption" tone="muted">
            {uiText("toolTruncated")}
          </Label>
        </If>
        <CopyButton
          value={text}
          label={uiText("toolCopyJson")}
          size={control.sm}
          tone="ghost"
        />
      </View>
      <Scroll style={{ maxHeight: previewHeight }}>
        <Selectable>
          <ToolOutput text={text().slice(0, props.limit)} />
        </Selectable>
      </Scroll>
    </>
  );
}
