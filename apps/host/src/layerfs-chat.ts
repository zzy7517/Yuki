import type {
  LayerChatResult,
  LayerGuide,
  OperationArgs,
} from "@yuki/client-contracts";
import { LAYERFS_VERSION, linuxBundleArch } from "@yuki/reposcan";
import type { AgentSnapshot, Agents } from "./agents";
import type { ConversationRecord } from "./conversations/store";
import type { Engine } from "./conversations/engine";
import type { Projects } from "./projects";
import type { Settings } from "./settings";
import { type Args, Refusal } from "@yuki/host-core/wire";

const INSTALL_CHATS_KEY = "layerfs.installChats";
const UPSTREAM_GUIDE_URL = `https://github.com/Ephemeral-AI-Lab/layerfs/blob/${LAYERFS_VERSION}/docs/install/README.md`;

export interface LayerInstallPromptInput {
  locale: "en" | "zh";
  machineName: string;
  platform: string;
  arch: string;
  installDir: string;
  buildDir: string;
  checks?: LayerGuide["checks"];
}

export interface LayerInstallChatTarget {
  machineId: string;
  machineName: string;
  platform: string;
  arch: string;
  installDir: string;
  buildDir: string;
  guide: LayerGuide;
}

export interface LayerInstallChatDeps {
  primaryId: string;
  agents: Agents;
  projects: Projects;
  settings: Settings;
  engine: Engine;
  defaultAgent: () => unknown;
  globalLeaderAgent: () => string | null;
  inspectTarget: (machineId: string) => Promise<LayerInstallChatTarget>;
  draftFreeChat: (
    agent: AgentSnapshot,
    name?: string,
    stewardId?: string | null,
  ) => ConversationRecord;
  publishConversation: (conversationId: string) => void;
}

function readInstallChats(settings: Settings): Record<string, string> {
  const raw = settings.get(INSTALL_CHATS_KEY);
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const result: Record<string, string> = {};
  for (const [machineId, conversationId] of Object.entries(raw)) {
    if (typeof conversationId === "string" && conversationId !== "") {
      result[machineId] = conversationId;
    }
  }
  return result;
}

export function saveInstallChat(
  settings: Settings,
  machineId: string,
  conversationId: string,
): void {
  const map = readInstallChats(settings);
  map[machineId] = conversationId;
  settings.set(INSTALL_CHATS_KEY, map);
}

function clearInstallChat(
  settings: Settings,
  machineId: string,
  conversationId: string,
): void {
  const map = readInstallChats(settings);
  if (map[machineId] !== conversationId) {
    return;
  }
  delete map[machineId];
  settings.set(INSTALL_CHATS_KEY, map);
}

export function machineForInstallChat(
  settings: Settings,
  conversationId: string,
): string | undefined {
  for (const [machineId, saved] of Object.entries(readInstallChats(settings))) {
    if (saved === conversationId) {
      return machineId;
    }
  }
  return undefined;
}

function fuseSummary(
  checks: LayerGuide["checks"],
  locale: "en" | "zh",
): string[] {
  if (!checks) {
    return [];
  }
  const lines: string[] = [];
  if (checks.helper === "missing") {
    const cmd =
      checks.manager === "apt"
        ? "sudo apt install fuse3"
        : checks.manager === "dnf"
          ? "sudo dnf install fuse3"
          : undefined;
    lines.push(
      locale === "zh"
        ? cmd
          ? `- 当前缺少 FUSE 3 工具（fusermount3），需在征得用户同意后安装（例如 \`${cmd}\`）。`
          : "- 当前缺少 FUSE 3 工具（fusermount3），需在征得用户同意后安装 fuse3。"
        : cmd
          ? `- Missing FUSE 3 helper (fusermount3); install it after user approval (e.g. \`${cmd}\`).`
          : "- Missing FUSE 3 helper (fusermount3); install fuse3 after user approval.",
    );
  } else if (checks.helper === "permissions") {
    lines.push(
      locale === "zh"
        ? "- 检测到 fusermount3 权限不符合要求（需要可执行、root 所有且带 setuid）；不要随意放宽权限，请先排查并说明。"
        : "- fusermount3 does not have expected root/setuid executable permissions; inspect and report without relaxing permissions.",
    );
  }
  if (checks.device === false) {
    lines.push(
      locale === "zh"
        ? "- 当前账号无法读写 /dev/fuse；不要修改 /dev/fuse 权限，请先检查用户的 FUSE 访问配置。"
        : "- Current account cannot read/write /dev/fuse; never change /dev/fuse permissions—inspect FUSE group/device access.",
    );
  }
  return lines;
}

export function buildLayerInstallPrompt(
  input: LayerInstallPromptInput,
): string {
  const { locale, machineName, platform, arch, installDir, buildDir, checks } =
    input;
  const isMac = platform === "darwin";
  const systemLabel = checks?.system ?? (isMac ? "macOS" : platform);
  const alreadyInstalled = checks?.installed === true;

  if (locale === "zh") {
    if (isMac) {
      return [
        `请在这台机器（${machineName}，${systemLabel} ${arch}）上安装 LayerFS ${LAYERFS_VERSION}。`,
        "",
        "使用以下固定目录，**不要向我询问构建目录或安装目录**：",
        `- 临时构建目录：\`${buildDir}\`（安装完成后删除）`,
        `- 持久安装目录：\`${installDir}\`（Yuki 会自动检测 \`${installDir}/bin/layerfs\`，无需修改 PATH）`,
        "",
        "执行要求：",
        `1. 检查 git、cargo / Rust 1.85.1 和可用磁盘空间；条件满足就直接按官方指南 ${UPSTREAM_GUIDE_URL}（标签 ${LAYERFS_VERSION}）编译 release 版的 \`layerfs-cli\` 与 \`layerfs-daemon\`。`,
        `2. 将 \`layerfs\` 和 \`layerfs-daemon\` 安装到 \`${installDir}/bin/\` 并确保可执行，运行 \`${installDir}/bin/layerfs --version\` 验证，再清理 \`${buildDir}\`。`,
        "3. 仅在确实需要 sudo、安装缺失的系统工具（如 Xcode CLT / rustup）或遇到阻塞问题时再问我；拒绝即停。",
        "4. 你回复完成后，Yuki 会自动检测程序、执行试挂载验证并启用 LayerFS；若验证失败会在本会话给出具体原因。",
      ].join("\n");
    }
    const linuxArch = linuxBundleArch(arch);
    const fuseLines = fuseSummary(checks, "zh");
    return [
      `请在这台机器（${machineName}，${systemLabel} ${arch}）上完成 LayerFS ${LAYERFS_VERSION} 的环境配置${alreadyInstalled ? "" : "与源码安装"}。`,
      ...(fuseLines.length ? ["", "已检测到的环境状态：", ...fuseLines] : []),
      ...(alreadyInstalled
        ? [
            "",
            "- 已检测到完整的 LayerFS 程序，本次只需协助解决 FUSE 环境问题，无需重新编译。",
          ]
        : [
            "",
            "使用以下固定目录，**不要向我询问构建目录或安装目录**：",
            `- 临时构建目录：\`${buildDir}\`（安装完成后删除）`,
            `- 持久安装目录：\`${installDir}\`（Yuki 会自动检测 \`${installDir}/bin/layerfs\`，无需修改 PATH）`,
          ]),
      "",
      "执行要求：",
      ...(alreadyInstalled
        ? [
            "1. 检查 FUSE 3 和 /dev/fuse 状态，在征得我同意后再执行 sudo 或安装系统包；拒绝即停。不要修改 /dev/fuse 或 fusermount3 的权限。",
          ]
        : [
            `1. 检查 FUSE 3、git、Rust 1.85.1、Docker 和磁盘空间；按官方指南 ${UPSTREAM_GUIDE_URL}（标签 ${LAYERFS_VERSION}）在 \`${buildDir}\` 构建并封装 Linux bundle。`,
            `2. 将 \`layerfs\` 和 \`layerfs-daemon\` 放入 \`${installDir}/bin/\`，将密封后的 Linux bundle 放入 \`${installDir}/bundle/linux-${linuxArch}/\`（包含 \`layerfs\`、\`layerfs-daemon\`、\`layerfs-sandbox-helper\`、\`bundle.json\`、\`sandbox-image.tar\`），运行 \`${installDir}/bin/layerfs --version\` 验证，再清理 \`${buildDir}\`。`,
            "3. 每次使用 sudo、安装系统包或拉取镜像前先征得我同意，拒绝即停；不要修改 /dev/fuse 或 fusermount3 的权限。",
          ]),
      "4. 你回复完成后，Yuki 会自动检测程序、执行试挂载验证并启用 LayerFS；若验证失败会在本会话给出具体原因。",
    ].join("\n");
  }

  if (isMac) {
    return [
      `Install LayerFS ${LAYERFS_VERSION} on this machine (${machineName}, ${systemLabel} ${arch}).`,
      "",
      "Use these fixed directories—do NOT ask me where to build or install:",
      `- Temporary build directory: \`${buildDir}\` (remove after installation)`,
      `- Permanent install directory: \`${installDir}\` (Yuki detects \`${installDir}/bin/layerfs\` automatically without changing PATH)`,
      "",
      "Steps:",
      `1. Inspect git, cargo / Rust 1.85.1, and free disk space. If prerequisites are ready, follow ${UPSTREAM_GUIDE_URL} at tag ${LAYERFS_VERSION} to build release \`layerfs-cli\` and \`layerfs-daemon\` directly without unnecessary questions.`,
      `2. Place \`layerfs\` and \`layerfs-daemon\` in \`${installDir}/bin/\` (executable), verify with \`${installDir}/bin/layerfs --version\`, and clean up \`${buildDir}\`.`,
      "3. Ask for approval only when sudo, installing missing system tools (such as Xcode CLT or rustup), or resolving a blocker is needed. Stop on refusal.",
      "4. After you finish replying, Yuki automatically detects the binary, runs mount verification, and enables LayerFS (or posts the exact error here if verification fails).",
    ].join("\n");
  }

  const linuxArch = linuxBundleArch(arch);
  const fuseLines = fuseSummary(checks, "en");
  return [
    `${alreadyInstalled ? "Configure FUSE for" : "Set up and install"} LayerFS ${LAYERFS_VERSION} on this machine (${machineName}, ${systemLabel} ${arch}).`,
    ...(fuseLines.length ? ["", "Detected environment:", ...fuseLines] : []),
    ...(alreadyInstalled
      ? [
          "",
          "- LayerFS is already installed; focus on resolving the FUSE prerequisites without rebuilding.",
        ]
      : [
          "",
          "Use these fixed directories—do NOT ask me where to build or install:",
          `- Temporary build directory: \`${buildDir}\` (remove after installation)`,
          `- Permanent install directory: \`${installDir}\` (Yuki detects \`${installDir}/bin/layerfs\` automatically without changing PATH)`,
        ]),
    "",
    "Steps:",
    ...(alreadyInstalled
      ? [
          "1. Inspect FUSE 3 and /dev/fuse. Ask for approval before any sudo command or system package install; stop on refusal. Never change /dev/fuse or fusermount3 permissions.",
        ]
      : [
          `1. Inspect FUSE 3, git, Rust 1.85.1, Docker, and free disk space. Follow ${UPSTREAM_GUIDE_URL} at tag ${LAYERFS_VERSION} to build and seal the Linux bundle in \`${buildDir}\`.`,
          `2. Place \`layerfs\` and \`layerfs-daemon\` in \`${installDir}/bin/\` and the sealed bundle in \`${installDir}/bundle/linux-${linuxArch}/\` (\`layerfs\`, \`layerfs-daemon\`, \`layerfs-sandbox-helper\`, \`bundle.json\`, \`sandbox-image.tar\`), verify with \`${installDir}/bin/layerfs --version\`, and clean up \`${buildDir}\`.`,
          "3. Ask for approval before each sudo command, system package install, or Docker image pull; stop on refusal. Never change /dev/fuse or fusermount3 permissions.",
        ]),
    "4. After you finish replying, Yuki automatically detects the binary, runs mount verification, and enables LayerFS (or posts the exact error here if verification fails).",
  ].join("\n");
}

export interface LayerVerifyOutcome {
  status: LayerGuide["status"];
  detail?: string;
}

export interface LayerInstallChatController {
  open: (
    args: Args<OperationArgs["layerfs"]["installChat"]>,
  ) => Promise<LayerChatResult>;
  onReply: (conversationId: string) => Promise<void>;
}

export interface LayerInstallChatFullDeps extends LayerInstallChatDeps {
  machineLabel: (machineId: string) => string;
  checkStatus: (machineId: string) => Promise<LayerGuide["status"]>;
  verifyAndEnable: (machineId: string) => Promise<LayerVerifyOutcome>;
  notifyChanged: (conversationId: string) => void;
  warn: (message: string) => void;
}

export function createLayerInstallChat(
  deps: LayerInstallChatFullDeps,
): LayerInstallChatController {
  const pending = new Map<string, Promise<LayerChatResult>>();
  const verifying = new Map<string, Promise<void>>();

  const open = async (
    args: Args<OperationArgs["layerfs"]["installChat"]>,
  ): Promise<LayerChatResult> => {
    const machineId = args.string("machineId");
    const selected = args.optionalString("agentId");
    const givenTitle = args.optionalString("title")?.trim();
    const rawLocale = args.optionalString("locale");
    const locale: "en" | "zh" = rawLocale === "zh" ? "zh" : "en";

    const inFlight = pending.get(machineId);
    if (inFlight) {
      const prior = await inFlight;
      return prior.kind === "chat" ? { ...prior, created: false } : prior;
    }

    const work = (async (): Promise<LayerChatResult> => {
      const target = await deps.inspectTarget(machineId);
      const { status } = target.guide;
      if (status !== "noPackage" && status !== "needsFuse") {
        return { kind: "changed" };
      }

      const eligible = (
        agent: AgentSnapshot | undefined,
      ): AgentSnapshot | undefined => {
        if (!agent || agent.systemRole) {
          return undefined;
        }
        if ((agent.machineId ?? deps.primaryId) !== machineId) {
          return undefined;
        }
        if (machineId !== deps.primaryId && !deps.projects.homeOf(agent.id)) {
          return undefined;
        }
        return agent;
      };

      if (selected !== undefined && !eligible(deps.agents.get(selected))) {
        throw new Refusal(
          "agent_other_machine",
          "Choose an agent on this machine.",
          { machineId, agentId: selected },
        );
      }

      const existingId = readInstallChats(deps.settings)[machineId];
      if (existingId !== undefined && existingId !== "") {
        const existing = deps.engine.conversations.get(existingId);
        if (
          existing &&
          !existing.archived &&
          existing.stewardId !== null &&
          eligible(deps.agents.get(existing.stewardId))
        ) {
          return { kind: "chat", conversationId: existing.id, created: false };
        }
        clearInstallChat(deps.settings, machineId, existingId);
      }

      let chosen: AgentSnapshot | undefined;
      if (selected !== undefined) {
        chosen = eligible(deps.agents.get(selected));
      } else {
        const preferred = deps.defaultAgent();
        const candidates = [
          typeof preferred === "string" ? preferred : null,
          deps.globalLeaderAgent(),
        ];
        for (const id of candidates) {
          if (id === null || id === "") {
            continue;
          }
          const found = eligible(deps.agents.get(id));
          if (found) {
            chosen = found;
            break;
          }
        }
        if (!chosen) {
          const all = deps.agents
            .list()
            .filter((a) => eligible(a) !== undefined)
            .sort((a, b) => a.name.localeCompare(b.name));
          chosen = all[0];
        }
      }

      if (!chosen) {
        return { kind: "agent" };
      }

      const title =
        (givenTitle ?? "") ||
        (locale === "zh"
          ? `安装 LayerFS · ${target.machineName}`
          : `Install LayerFS · ${target.machineName}`);
      const prompt = buildLayerInstallPrompt({
        locale,
        machineName: target.machineName,
        platform: target.platform,
        arch: target.arch,
        installDir: target.installDir,
        buildDir: target.buildDir,
        checks: target.guide.checks,
      });

      // The chat is durable only when its first prompt and reply are accepted.
      const record = deps.draftFreeChat(chosen, title, chosen.id);
      await deps.engine.send(
        {
          conversationId: record.id,
          text: prompt,
          mentions: [],
        },
        {
          chat: record,
          uploads: new Map(),
          accepted: () => {
            saveInstallChat(deps.settings, machineId, record.id);
            deps.publishConversation(record.id);
          },
        },
      );
      return { kind: "chat", conversationId: record.id, created: true };
    })();

    pending.set(machineId, work);
    try {
      return await work;
    } finally {
      if (pending.get(machineId) === work) {
        pending.delete(machineId);
      }
    }
  };

  const verify = async (
    machineId: string,
    conversationId: string,
  ): Promise<void> => {
    const active = (): boolean => {
      if (readInstallChats(deps.settings)[machineId] !== conversationId) {
        return false;
      }
      const chat = deps.engine.conversations.get(conversationId);
      if (chat && !chat.archived) {
        return true;
      }
      clearInstallChat(deps.settings, machineId, conversationId);
      return false;
    };
    try {
      if (!active()) {
        return;
      }
      const current = await deps.checkStatus(machineId);
      if (!active()) {
        return;
      }
      if (current === "enabled") {
        clearInstallChat(deps.settings, machineId, conversationId);
        return;
      }
      if (current !== "available" && current !== "automatic") {
        return;
      }
      const outcome = await deps.verifyAndEnable(machineId);
      if (!active()) {
        return;
      }
      const machine = deps.machineLabel(machineId);
      if (outcome.status === "enabled") {
        clearInstallChat(deps.settings, machineId, conversationId);
        deps.engine.timeline.system(
          conversationId,
          `LayerFS verified and enabled automatically on ${machine}.`,
          { event: "layerfs_enabled", machine },
        );
        deps.notifyChanged(conversationId);
      } else if (
        outcome.status === "verifyFailed" ||
        outcome.status === "failed"
      ) {
        deps.engine.timeline.system(
          conversationId,
          outcome.detail !== undefined && outcome.detail !== ""
            ? `LayerFS mount verification failed on ${machine}: ${outcome.detail}`
            : `LayerFS mount verification failed on ${machine}.`,
          {
            event: "layerfs_verify_failed",
            machine,
            ...(outcome.detail !== undefined && outcome.detail !== ""
              ? { detail: outcome.detail }
              : {}),
          },
        );
        deps.notifyChanged(conversationId);
      }
    } catch (error) {
      deps.warn(
        `[layerfs] auto-verify after install chat failed: ${String(error)}`,
      );
    }
  };

  // A later reply may be from a replacement chat. Serialize checks on the
  // machine while preserving each reply's own chat identity.
  const onReply = async (conversationId: string): Promise<void> => {
    const machineId = machineForInstallChat(deps.settings, conversationId);
    if (machineId === undefined || machineId === "") {
      return;
    }
    const previous = verifying.get(machineId);
    const check = async (): Promise<void> => {
      if (previous) {
        await Promise.allSettled([previous]);
      }
      await verify(machineId, conversationId);
    };
    const work = check();
    verifying.set(machineId, work);
    try {
      await work;
    } finally {
      if (verifying.get(machineId) === work) {
        verifying.delete(machineId);
      }
    }
  };

  return { open, onReply };
}
