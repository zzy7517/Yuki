import { context, locale, localeSettings, signal } from "nsh";
import { setLocale } from "nsh/i18n";
import { clientMessages } from "./messages";
import { createStoredSignal } from "../services/stored";

export const languageChoices = ["system", "zh", "en"] as const;
type LanguagePreference = (typeof languageChoices)[number];
type Language = Exclude<LanguagePreference, "system">;

const messages = {
  settings: ["Settings", "设置"],
  appearance: ["Appearance", "外观"],
  keyboardShortcuts: ["Keyboard shortcuts", "快捷键"],
  agents: ["Agents", "智能体"],
  customAgents: ["Custom agents", "自定义智能体"],
  modelServices: ["Model services", "模型服务"],
  machines: ["Machines", "机器"],
  logs: ["SSH logs", "SSH 日志"],
  sshHosts: ["SSH hosts", "SSH 主机"],
  channels: ["Messaging", "外部聊天"],
  remoteAccess: ["Remote access", "手机远程连接"],
  chats: ["Chats", "聊天"],
  prompts: ["Prompts", "提示词"],
  memoryTitle: ["Memory", "记忆"],
  mcpServers: ["MCP servers", "MCP 服务器"],
  skills: ["Skills", "技能"],
  runtimes: ["Runtimes", "运行方式"],
  archived: ["Archived", "已归档"],
  notifications: ["Notifications", "通知"],
  beta: ["Beta", "Beta"],
  update: ["Update", "更新"],
  network: ["Network", "网络"],
  more: ["More", "更多"],
  search: ["Search", "搜索"],
  chat: ["Chat", "聊天"],
  projects: ["Projects", "项目"],
  artifacts: ["Artifacts", "产物"],
  tasks: ["Tasks", "任务"],
  usage: ["Usage", "用量"],
  workspaces: ["Workspaces", "工作区"],
  routines: ["Routines", "定时任务"],
  schedules: ["Schedules", "定时任务"],
  plugins: ["Plugins", "插件"],
  computerUse: ["Computer use", "电脑操作"],
  pending: ["Inbox", "收件箱"],
  captain: ["Captain", "Captain"],
  captainNoConversation: [
    "No conversation with Captain yet",
    "还没有和 Captain 对话",
  ],
  working: ["Working", "工作中"],
  idle: ["Idle", "空闲"],
  searchConversations: ["Search conversations", "搜索对话"],
  newConversation: ["New conversation", "新建对话"],
  newGroup: ["New chat", "新建聊天"],
  noConversations: ["No chats yet", "还没有聊天"],
  expandSidebar: ["Expand sidebar", "展开侧栏"],
  collapseSidebar: ["Collapse sidebar", "收起侧栏"],
  resizeSidebar: ["Resize sidebar", "调整侧栏宽度"],
  resizePanel: ["Resize panel", "调整面板宽度"],
  resizeTaskRail: ["Resize task properties", "调整任务属性栏宽度"],
  back: ["Back", "返回"],
  close: ["Close", "关闭"],
  windowMinimize: ["Minimize", "最小化"],
  windowMaximize: ["Maximize", "最大化"],
  windowRestore: ["Restore", "还原"],
  windowClose: ["Close window", "关闭窗口"],
  colorMode: ["Color mode", "颜色模式"],
  system: ["System", "跟随系统"],
  light: ["Light", "浅色"],
  dark: ["Dark", "深色"],
  theme: ["Theme", "主题"],
  themeImport: ["Import theme", "导入主题"],
  themeExport: ["Export theme", "导出主题"],
  themeRemove: ["Remove theme", "删除主题"],
  themeImported: ["Imported theme", "导入的主题"],
  themeImportNotTheme: ["This file is not a theme", "这个文件不是主题"],
  themeExportBody: [
    "The theme as its file holds it. Paste it into a file ending in .json, or send it to another device and import it there.",
    "主题文件的内容。粘贴到以 .json 结尾的文件里，或者发到另一台设备上导入。",
  ],
  themeLightOnly: ["Light only", "仅浅色"],
  themeDarkOnly: ["Dark only", "仅深色"],
  themeRemovedToast: ["Removed theme “{{name}}”", "已删除主题「{{name}}」"],
  language: ["Language", "语言"],
  languageSystem: ["Follow system", "跟随系统"],
  chatWidth: ["Chat content width", "聊天内容宽度"],
  chatWidthHint: [
    "In a narrow window, some of these look the same.",
    "窗口窄时，几个选项看起来可能一样。",
  ],
  comfortableWidthHint: [
    "Comfortable adds side margins and limits text to 720 px.",
    "舒适模式两侧留白，正文最宽 720 像素。",
  ],
  picturesInMessages: ["Images in messages", "消息里的图片"],
  picturesInMessagesHint: [
    "Compact shows the file's name; expanded shows the image.",
    "紧凑只显示文件名，展开显示图片。",
  ],
  picturesCompact: ["Compact", "紧凑"],
  picturesExpanded: ["Expanded", "展开"],
  narrow: ["Narrow", "窄"],
  comfortable: ["Comfortable", "舒适"],
  standard: ["Standard", "标准"],
  full: ["Full", "占满"],
  fonts: ["Fonts", "字体"],
  interfaceFont: ["Interface font", "界面字体"],
  interfaceFontHint: [
    "A font installed on this computer.",
    "本机已安装的字体。",
  ],
  shippedFont: ["Automatic", "自动"],
  monoFont: ["Monospace font", "等宽字体"],
  monoFontHint: [
    "For code, paths and branch names.",
    "用于代码、路径和分支名。",
  ],
  shippedMonoFont: ["IBM Plex Mono", "IBM Plex Mono"],
  invalidFont: [
    "Enter a single font name with at most 64 characters.",
    "请输入一个字体名称，最多 64 个字符。",
  ],
  conversationRail: ["Conversation rail", "对话索引"],
  conversationRailHint: [
    "Jump between turns on the left after four prompts on larger screens.",
    "电脑和平板上提问满四次后，点左侧刻度跳到对应轮次。",
  ],
  elementPicker: ["Element picker", "选取元素"],
  elementPickerHint: [
    "Click any element to copy its component and source location.",
    "点页面上的任意元素，复制它的组件和源码位置。",
  ],
  pickerCopied: ["Copied source location", "已复制源码位置"],
  pickerCopyFailed: ["Could not copy source location", "无法复制源码位置"],
} as const;

export type Message = keyof typeof messages;

function systemLanguage(): Language {
  const preferred = localeSettings().languages;
  for (const tag of preferred.length ? preferred : [locale()]) {
    const code = tag.toLowerCase().split(/[-_]/u)[0];
    if (code === "en" || code === "zh") {
      return code;
    }
  }
  return "en";
}

const languageKey = "yuki.language.v1";
const preference = signal<LanguagePreference>("system");
function selectedLanguage(): Language {
  const value = preference();
  return value === "system" ? systemLanguage() : value;
}
export const LanguageSettings = context<
  ReturnType<typeof createLanguagePreference> | undefined
>(undefined);

export function createLanguagePreference() {
  function apply(value: LanguagePreference): void {
    preference.set(value);
    setLocale(value === "system" ? null : value);
  }

  const stored = createStoredSignal<LanguagePreference>({
    key: languageKey,
    initial: preference(),
    eager: true,
    parse: (saved) => (saved === "en" || saved === "zh" ? saved : undefined),
    onApply: apply,
  });

  return {
    preference,
    language: selectedLanguage,
    set(value: LanguagePreference): void {
      stored.set(value);
    },
  };
}

export function useText() {
  return (message: Message) =>
    messages[message][selectedLanguage() === "zh" ? 1 : 0];
}

export function formatLocale() {
  return selectedLanguage() === "zh" ? "zh-CN" : "en-US";
}

export function uiText(
  key: keyof typeof clientMessages,
  values?: Record<string, unknown>,
): string {
  const chinese = formatLocale() === "zh-CN";
  const text: string = clientMessages[key][chinese ? 1 : 0];
  if (values === undefined) {
    return text;
  }
  // A placeholder the caller did not fill stays as it is written: the text names what is
  // missing, and `undefined` on the screen reads as a value the database did not have.
  return text.replaceAll(/\{\{(\w+)\}\}/gu, (placeholder, name: string) =>
    values[name] === undefined || values[name] === null
      ? placeholder
      : String(values[name]),
  );
}

export function localizedText(english: string, chinese: string): string {
  return selectedLanguage() === "zh" ? chinese : english;
}
