/**
 * Restrained Tone UI resource telemetry components for Settings › Machines and Machine Details.
 *
 * Design principles (`docs/DESIGN.md`):
 * - Quiet monochrome `mono` numbers under normal load; color (`warning` / `red`) appears only
 *   when CPU, memory, or disk crosses an alert threshold, always paired with exact values or text.
 * - Zero placeholder layout when the host or remote daemon does not report resources.
 * - On-demand session polling runs only while a detail modal is open for an online machine and
 *   stops immediately on unmount.
 */
import type {
  MachineResourcesResult,
  MachineResourcesView,
  MachineSessionResourceView,
} from "@yuki/client-contracts";
import { cleanup, computed, effect, signal, View, type JSX } from "nsh";

import { canHover } from "../../../ui/pointer";

import { uiText } from "../../../i18n";
import { formatBytes } from "../../../services/format-bytes";
import { useHost } from "../../../services/host";
import {
  Meter,
  colors,
  focusRing,
  Label,
  row,
  hoverFade,
  StatusDot,
  type light,
  space,
  weight,
} from "../../../ui";

const GIB = 1024 ** 3;
const LOW_DISK_WARNING_BYTES = 10 * GIB;
const LOW_DISK_CRITICAL_BYTES = 2 * GIB;
const CPU_WARNING_PERCENT = 85;
const MEMORY_WARNING_PERCENT = 85;
const MEMORY_CRITICAL_PERCENT = 95;
const DISK_WARNING_PERCENT = 85;
const DISK_CRITICAL_PERCENT = 95;
const LIVE_REFRESH_MS = 5000;

export type ResourceAlertLevel = "normal" | "warning" | "critical";

const compactBytes = (bytes: number): string =>
  formatBytes(bytes, { compact: true });

export function cpuAlertLevel(
  resources: MachineResourcesView,
): ResourceAlertLevel {
  const pct = resources.cpu.percent;
  if (pct !== null && pct >= CPU_WARNING_PERCENT) {
    return "warning";
  }
  return "normal";
}

export function memoryAlertLevel(
  resources: MachineResourcesView,
): ResourceAlertLevel {
  if (
    resources.memory.pressure === "critical" ||
    resources.memory.usedPercent >= MEMORY_CRITICAL_PERCENT
  ) {
    return "critical";
  }
  if (
    resources.memory.pressure === "warning" ||
    resources.memory.usedPercent >= MEMORY_WARNING_PERCENT
  ) {
    return "warning";
  }
  return "normal";
}

export function diskAlertLevel(
  resources: MachineResourcesView,
): ResourceAlertLevel {
  const disk = resources.disk;
  if (!disk) {
    return "normal";
  }
  if (
    disk.usedPercent >= DISK_CRITICAL_PERCENT ||
    disk.freeBytes < LOW_DISK_CRITICAL_BYTES
  ) {
    return "critical";
  }
  if (
    disk.usedPercent >= DISK_WARNING_PERCENT ||
    disk.freeBytes < LOW_DISK_WARNING_BYTES
  ) {
    return "warning";
  }
  return "normal";
}

function summaryTextTone(level: ResourceAlertLevel): keyof typeof light {
  if (level === "critical") {
    return "red";
  }
  if (level === "warning") {
    return "warningInk";
  }
  return "muted";
}

function detailTextTone(level: ResourceAlertLevel): keyof typeof light {
  if (level === "critical") {
    return "red";
  }
  if (level === "warning") {
    return "warningInk";
  }
  return "ink";
}

function meterTone(level: ResourceAlertLevel): keyof typeof light {
  if (level === "critical") {
    return "red";
  }
  if (level === "warning") {
    return "warning";
  }
  return "mutedInk";
}

function alertNotice(resources: MachineResourcesView): {
  label: string;
  level: ResourceAlertLevel;
} | null {
  const mem = memoryAlertLevel(resources);
  if (mem === "critical") {
    return {
      label: uiText("machineResourcePressureCritical"),
      level: "critical",
    };
  }
  const disk = diskAlertLevel(resources);
  if (disk === "critical") {
    return {
      label: uiText("machineResourceCriticalDisk"),
      level: "critical",
    };
  }
  if (mem === "warning") {
    return {
      label: uiText("machineResourcePressureWarning"),
      level: "warning",
    };
  }
  if (disk === "warning") {
    return {
      label: uiText("machineResourceLowDisk"),
      level: "warning",
    };
  }
  if (cpuAlertLevel(resources) === "warning") {
    return {
      label: uiText("machineResourceHighCpu"),
      level: "warning",
    };
  }
  return null;
}

function MetricChip(props: {
  text: string;
  level: ResourceAlertLevel;
}): JSX.Element {
  const c = colors();
  return (
    <View style={{ ...row, gap: space[4], flexShrink: 0 }}>
      <If when={props.level !== "normal"}>
        <StatusDot
          color={props.level === "critical" ? c().red : c().warning}
          failed={props.level === "critical"}
        />
      </If>
      <Label
        variant="caption"
        mono
        tone={summaryTextTone(props.level)}
        lines={1}
      >
        {props.text}
      </Label>
    </View>
  );
}

/**
 * Compact inline mono telemetry strip shown on machine rows in Settings › Machines.
 * Quiet monochrome when healthy; highlights only the specific metric crossing an alert threshold.
 */
export function MachineResourceSummary(props: {
  resources: MachineResourcesView;
  testID?: string;
}): JSX.Element {
  const cpuText = (): string =>
    props.resources.cpu.percent !== null
      ? uiText("machineResourceCpuShort", {
          percent: props.resources.cpu.percent,
        })
      : uiText("machineResourceCpuCores", {
          cores: props.resources.cpu.logicalCores,
        });
  const memText = (): string =>
    uiText("machineResourceMemShort", {
      used: compactBytes(props.resources.memory.usedBytes),
      total: compactBytes(props.resources.memory.totalBytes),
    });
  const diskText = (): string | null =>
    props.resources.disk
      ? uiText("machineResourceDiskShort", {
          free: compactBytes(props.resources.disk.freeBytes),
        })
      : null;

  return (
    <View
      testID={props.testID}
      style={{
        ...row,
        flexWrap: "wrap",
        gap: space[12],
        rowGap: space[2],
      }}
    >
      <MetricChip text={cpuText()} level={cpuAlertLevel(props.resources)} />
      <MetricChip text={memText()} level={memoryAlertLevel(props.resources)} />
      <If when={diskText()}>
        {(text) => (
          <MetricChip text={text()} level={diskAlertLevel(props.resources)} />
        )}
      </If>
    </View>
  );
}

function ResourceMeterRow(props: {
  label: string;
  valueText: string;
  percent: number | null;
  level: ResourceAlertLevel;
}): JSX.Element {
  return (
    <View style={{ gap: space[4] }}>
      <View
        style={{
          ...row,
          justifyContent: "space-between",
          gap: space[8],
          flexWrap: "wrap",
        }}
      >
        <Label variant="small" tone="mutedInk">
          {props.label}
        </Label>
        <Label
          variant="small"
          mono
          tone={detailTextTone(props.level)}
          lines={1}
        >
          {props.valueText}
        </Label>
      </View>
      <If when={props.percent !== null}>
        <Meter
          linear
          value={props.percent ?? 0}
          max={100}
          tone={meterTone(props.level)}
        />
      </If>
    </View>
  );
}

function sessionDisplayTitle(session: MachineSessionResourceView): string {
  if (session.taskNumber !== null && session.taskNumber !== undefined) {
    return uiText("machineResourceSessionTask", {
      number: session.taskNumber,
      title: session.taskTitle ?? session.runtimeId,
    });
  }
  if (
    session.conversationTitle !== undefined &&
    session.conversationTitle !== null &&
    session.conversationTitle !== ""
  ) {
    return session.conversationTitle;
  }
  if (
    session.agentName !== undefined &&
    session.agentName !== null &&
    session.agentName !== ""
  ) {
    return session.agentName;
  }
  return session.runtimeId;
}

function SessionResourceRow(props: {
  session: MachineSessionResourceView;
  maxMemoryBytes: number;
  onTask?: (id: string, returnToPage?: boolean) => void;
}): JSX.Element {
  const c = colors();
  const title = (): string => sessionDisplayTitle(props.session);
  const subline = (): string => {
    const parts: string[] = [props.session.runtimeId];
    if (
      props.session.agentName !== undefined &&
      props.session.agentName !== null &&
      props.session.agentName !== "" &&
      props.session.agentName !== title()
    ) {
      parts.push(props.session.agentName);
    }
    if (props.session.shared === true) {
      parts.push(uiText("machineResourceSessionShared"));
    }
    return parts.join(" · ");
  };
  const metrics = (): string => {
    const parts: string[] = [];
    if (props.session.memoryBytes !== null) {
      parts.push(compactBytes(props.session.memoryBytes));
    }
    if (props.session.cpuPercentOfMachine !== null) {
      parts.push(
        uiText("machineResourceSessionCpu", {
          percent: props.session.cpuPercentOfMachine,
        }),
      );
    }
    if (props.session.processCount !== null) {
      parts.push(
        uiText("machineResourceSessionProc", {
          count: props.session.processCount,
        }),
      );
    }
    return parts.join(" · ");
  };
  const clickable = (): boolean =>
    Boolean(props.session.taskId && props.onTask);
  const openTask = (): void => {
    if (
      props.session.taskId !== undefined &&
      props.session.taskId !== null &&
      props.session.taskId !== "" &&
      props.onTask
    ) {
      props.onTask(props.session.taskId);
    }
  };

  const inner = (): JSX.Element => (
    <View style={{ gap: space[4] }}>
      <View
        style={{
          ...row,
          justifyContent: "space-between",
          alignItems: "flex-start",
          gap: space[8],
        }}
      >
        <View
          style={{
            ...row,
            flex: 1,
            minWidth: 0,
            alignItems: "center",
            gap: space[8],
          }}
        >
          <StatusDot
            color={props.session.running ? c().blue : c().strong}
            running={props.session.running}
          />
          <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
            <Label variant="small" lines={1}>
              {title()}
            </Label>
            <Label variant="caption" mono tone="muted" lines={1}>
              {subline()}
            </Label>
          </View>
        </View>
        <If when={metrics() !== ""}>
          <Label
            variant="caption"
            mono
            tone="mutedInk"
            lines={1}
            style={{ flexShrink: 0 }}
          >
            {metrics()}
          </Label>
        </If>
      </View>
      <If when={props.session.memoryBytes !== null && props.maxMemoryBytes > 0}>
        <Meter
          value={props.session.memoryBytes ?? 0}
          max={props.maxMemoryBytes}
          tone="strong"
        />
      </If>
    </View>
  );

  return (
    <If
      when={clickable()}
      else={
        <View
          style={{
            paddingVertical: space[8],
            borderTopWidth: 1,
            borderColor: c().border,
          }}
        >
          {inner()}
        </View>
      }
    >
      <View
        role="button"
        accessibilityLabel={title()}
        onPress={openTask}
        focusVisibleStyle={focusRing(c(), "inset")}
        hoverStyle={
          canHover ? { backgroundColor: c().selectedSoft } : undefined
        }
        style={{
          paddingVertical: space[8],
          borderTopWidth: 1,
          borderColor: c().border,
          cursor: "pointer",
          ...hoverFade(),
        }}
      >
        {inner()}
      </View>
    </If>
  );
}

/**
 * Detail-dialog resource block shared by `MachineDetail` and `SshDetailsDialog`.
 *
 * Quietly omits itself when the host lacks `machines.resources` and no presence snapshot is
 * present, or when an older remote daemon reports `sessionsSupported: false` with no machine data.
 */
export function MachineResourcePanel(props: {
  machineId: string;
  online: boolean;
  initial?: MachineResourcesView | null;
  phone: boolean;
  /** Hairline divider placement: `"top"` (default, after borderless `Descriptions`) or `"bottom"` (between bordered rows). */
  border?: "top" | "bottom";
  onTask?: (id: string, returnToPage?: boolean) => void;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const snapshot = signal<MachineResourcesResult | null>(null);
  let alive = true;
  cleanup(() => {
    alive = false;
  });

  effect(() => {
    const machineId = props.machineId;
    const online = props.online;
    if (!online || !host.can("machines.resources")) {
      snapshot.set(null);
      return;
    }
    let current = true;
    let inFlight = false;
    const fetchOnce = (): void => {
      if (inFlight || !current || !alive) {
        return;
      }
      inFlight = true;
      void host
        .call<MachineResourcesResult>("machines", "resources", { machineId })
        .then(
          (result) => {
            if (current && alive) {
              snapshot.set(result);
            }
          },
          () => {
            // Keep last known reading on transient error; never disrupt details view.
          },
        )
        .finally(() => {
          inFlight = false;
        });
    };
    fetchOnce();
    const timer = setInterval(fetchOnce, LIVE_REFRESH_MS);
    cleanup(() => {
      current = false;
      clearInterval(timer);
    });
  });

  const machine = computed(() =>
    props.online ? (snapshot()?.machine ?? props.initial ?? null) : null,
  );
  const sessionsSupported = (): boolean =>
    props.online && snapshot()?.sessionsSupported === true;
  const sessions = (): MachineSessionResourceView[] =>
    props.online ? [...(snapshot()?.sessions ?? [])] : [];
  const maxSessionMemory = computed(() =>
    sessions().reduce((max, entry) => Math.max(max, entry.memoryBytes ?? 0), 0),
  );
  const notice = computed(() => {
    const current = machine();
    return current ? alertNotice(current) : null;
  });

  const cpuValueText = (res: MachineResourcesView): string =>
    res.cpu.percent !== null && res.cpu.usedCores !== null
      ? uiText("machineResourceCpuDetail", {
          percent: res.cpu.percent,
          used: res.cpu.usedCores.toFixed(1).replace(/\.0$/u, ""),
          cores: res.cpu.logicalCores,
        })
      : uiText("machineResourceCpuCores", {
          cores: res.cpu.logicalCores,
        });

  const memValueText = (res: MachineResourcesView): string =>
    uiText("machineResourceMemDetail", {
      used: compactBytes(res.memory.usedBytes),
      total: compactBytes(res.memory.totalBytes),
      percent: res.memory.usedPercent,
    });

  const diskValueText = (res: MachineResourcesView): string =>
    res.disk
      ? uiText("machineResourceDiskDetail", {
          free: compactBytes(res.disk.freeBytes),
          total: compactBytes(res.disk.totalBytes),
        })
      : "";

  return (
    <If when={machine() !== null || sessionsSupported()}>
      <View
        testID={`machine-resources-${props.machineId}`}
        style={{
          paddingHorizontal: space[16],
          paddingVertical: space[12],
          gap: space[12],
          ...(props.border === "bottom"
            ? { borderBottomWidth: 1 }
            : { borderTopWidth: 1 }),
          borderColor: c().border,
        }}
      >
        <If when={machine()}>
          {(res) => (
            <View style={{ gap: space[12] }}>
              <View
                style={{
                  ...row,
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: space[8],
                }}
              >
                <Label variant="small" weight={weight.strong}>
                  {uiText("machineResourcesTitle")}
                </Label>
                <If when={notice()}>
                  {(alert) => (
                    <View style={{ ...row, gap: space[4] }}>
                      <StatusDot
                        color={
                          alert().level === "critical" ? c().red : c().warning
                        }
                        failed={alert().level === "critical"}
                      />
                      <Label
                        variant="caption"
                        tone={
                          alert().level === "critical" ? "red" : "warningInk"
                        }
                      >
                        {alert().label}
                      </Label>
                    </View>
                  )}
                </If>
              </View>
              <ResourceMeterRow
                label={uiText("machineResourceCpu")}
                valueText={cpuValueText(res())}
                percent={res().cpu.percent}
                level={cpuAlertLevel(res())}
              />
              <ResourceMeterRow
                label={uiText("machineResourceMemory")}
                valueText={memValueText(res())}
                percent={res().memory.usedPercent}
                level={memoryAlertLevel(res())}
              />
              <If when={res().disk}>
                {(disk) => (
                  <ResourceMeterRow
                    label={uiText("machineResourceDisk")}
                    valueText={diskValueText(res())}
                    percent={disk().usedPercent}
                    level={diskAlertLevel(res())}
                  />
                )}
              </If>
            </View>
          )}
        </If>
        <If when={sessionsSupported()}>
          <View style={{ gap: space[4] }}>
            <View
              style={{
                ...row,
                justifyContent: "space-between",
                alignItems: "center",
                gap: space[8],
                paddingTop: machine() !== null ? space[4] : 0,
              }}
            >
              <Label variant="small" weight={weight.strong}>
                {uiText("machineResourceSessionsTitle")}
              </Label>
              <Label variant="caption" mono tone="muted">
                {snapshot()?.totalLiveSessions ?? 0}
              </Label>
            </View>
            <If
              when={sessions().length > 0}
              else={
                <Label variant="small" tone="muted">
                  {uiText("machineResourceNoSessions")}
                </Label>
              }
            >
              <View>
                <Each of={sessions()} key={(entry) => entry.sessionId}>
                  {(entry) => (
                    <SessionResourceRow
                      session={entry()}
                      maxMemoryBytes={maxSessionMemory()}
                      onTask={props.onTask}
                    />
                  )}
                </Each>
              </View>
              <If when={snapshot()?.sessionsTruncated}>
                <Label variant="caption" tone="muted">
                  {uiText("machineResourceSessionsTruncated", {
                    shown: sessions().length,
                    total: snapshot()?.totalLiveSessions ?? sessions().length,
                  })}
                </Label>
              </If>
            </If>
          </View>
        </If>
      </View>
    </If>
  );
}
