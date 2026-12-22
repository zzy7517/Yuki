// Settings › Skills: unified cross-runtime skills list and symlink sharing (docs/DESIGN.md §13).
export const skillLibraryMessages = {
  // The pane.
  libraryHintRuntime: [
    "Click runtime icons on any skill to share it across runtimes on this machine",
    "点击任意技能下方的运行时图标，即可跨运行时直接共享软链",
  ],
  libraryHint: [
    "Click agent icons on any skill to share it across runtimes on this host",
    "点击任意技能下方的智能体图标，即可跨运行时共享",
  ],
  libraryAdd: ["Add skill", "添加技能"],
  librarySelectPrompt: [
    "Select a skill to view details",
    "选择一个技能查看详情",
  ],
  libraryDefinition: ["Content", "说明与内容"],
  libraryCopyContent: ["Copy SKILL.md", "复制 SKILL.md"],
  libraryPreviewLoading: ["Loading SKILL.md…", "正在读取 SKILL.md…"],
  libraryRemoveEllipsis: ["Remove…", "移除…"],
  libraryUnsavedTitle: ["Discard unsaved changes?", "丢弃未保存的修改？"],
  libraryUnsavedBody: [
    "Your changes to SKILL.md haven't been saved yet",
    "对 SKILL.md 的修改尚未保存",
  ],
  libraryEmptyTitle: ["No skills yet", "还没有技能"],
  libraryEmptyHintRuntime: [
    "Create a skill, add one from a folder or Git repository, or pick one from Discover",
    "新建技能、从文件夹或 Git 仓库添加，或从「发现」挑选并在运行时之间共享",
  ],
  libraryEmptyHint: [
    "Add one from a folder or repository, make a new one, or take one from Discover",
    "从文件夹或仓库添加一个、新建一个，或者从「发现」里挑一个",
  ],
  libraryLoading: ["Loading skills…", "正在加载技能…"],
  libraryDidNotLoad: ["Skills didn't load", "技能没加载出来"],
  // A row of the list.
  librarySourceFolder: ["Local folder", "本地文件夹"],
  librarySourceShared: ["~/.agents/skills", "~/.agents/skills"],
  libraryNoAgents: ["No agent ticked", "未勾选智能体"],
  libraryNoDescription: ["No description", "没有描述"],
  // What in a skill asks to be looked at.
  libraryMarkEdited: ["Changed here", "在这里改过"],
  libraryMarkUpdate: ["Update ready", "有更新"],
  libraryMarkConflict: ["Conflict", "冲突"],
  libraryMarkCopy: ["Copy", "副本"],
  libraryMarkMissing: ["Folder gone", "文件夹不见了"],
  libraryNativeOriginal: ["Original", "原件"],
  librarySharedDir: ["Shared folder", "共享目录"],
  libraryOwnCannotRemove: [
    "Original lives in {{runtime}}; Yuki never deletes original skills",
    "原件位于 {{runtime}} 目录，Yuki 不会删除原件",
  ],
  librarySharedCannotRemove: [
    "{{runtime}} reads this directly from ~/.agents/skills",
    "{{runtime}} 直接从 ~/.agents/skills 读取，无需单独链接",
  ],
  // The add dialog.
  libraryWayFolder: ["Local folder", "本地文件夹"],
  libraryWayGit: ["Git", "Git"],
  libraryFolderField: ["Folder", "文件夹"],
  libraryFolderPlaceholder: ["~/skills/my-skill", "~/skills/my-skill"],
  libraryFolderHint: [
    "A folder with a SKILL.md in it, on the computer the library is on",
    "里面有 SKILL.md 的文件夹，在当前主机上",
  ],
  libraryChosenNote: [
    "Copies into Yuki · {{path}}",
    "将复制到 Yuki · {{path}}",
  ],
  libraryBrowserFile: [
    "A file is not a folder of a skill",
    "文件不是技能的文件夹",
  ],
  libraryGitField: ["Git address", "Git 地址"],
  libraryGitPlaceholder: [
    "https://github.com/owner/repo.git",
    "https://github.com/owner/repo.git",
  ],
  librarySubPathField: ["Sub-folder in the repository", "仓库里的子文件夹"],
  librarySubPathPlaceholder: ["skills/my-skill", "skills/my-skill"],
  libraryRefField: ["Branch or tag", "分支或标签"],
  libraryRefPlaceholder: ["main", "main"],
  libraryGitOptionalHint: [
    "Both are optional. Left empty, the repository's top folder is taken at its current head",
    "两项都可不填。留空就取仓库的顶层文件夹和它当前的分支",
  ],
  // The skill detail pane.
  libraryAgentsHintRuntime: [
    "Unchecking removes only links created by Yuki; originals and ~/.agents/skills stay untouched",
    "取消勾选只会移除 Yuki 创建的软链，原件与 ~/.agents/skills 保持不动",
  ],
  libraryAgentsHint: [
    "New sessions of the ticked agents read it. Sessions already open do not",
    "勾上的智能体的新会话会读到它，已经打开的会话不会",
  ],
  librarySharedFolderNote: [
    "{{names}} read it too. They share a skills folder with a ticked agent",
    "{{names}} 也会读到它，它们和已勾选的智能体共用一个技能文件夹",
  ],
  libraryAgentOtherMachine: ["On another machine", "在另一台机器上"],
  libraryAgentNoFolder: [
    "No skills folder for this runtime",
    "这种运行方式没有技能文件夹",
  ],
  libraryWhere: ["Where it is", "放在哪里"],
  libraryNotPlacedRuntime: ["No runtime selected", "还没有选择运行时"],
  libraryNotPlaced: [
    "Not placed for any agent yet",
    "还没有放进任何智能体的技能文件夹",
  ],
  libraryStateLinked: ["Linked", "链接"],
  libraryStateCopied: ["Copy", "副本"],
  libraryStateConflict: ["Conflict", "冲突"],
  libraryStateKept: ["Kept as it was", "留着原来的"],
  libraryStateError: ["Could not be placed", "出错"],
  libraryUseLibrary: ["Use the library's", "用资源库的"],
  libraryKeepThere: ["Keep what's there", "留着原来的"],
  libraryConflictFolder: [
    "A folder of that name is already there. Yuki did not put it",
    "那里已经有一个同名的文件夹，不是 Yuki 放的",
  ],
  libraryConflictFile: [
    "A file of that name is already there. Yuki did not put it",
    "那里已经有一个同名的文件，不是 Yuki 放的",
  ],
  libraryConflictLink: [
    "A link of that name is already there. Yuki did not put it",
    "那里已经有一个同名的链接，不是 Yuki 放的",
  ],
  libraryKeptNote: [
    "What stands there was kept. Yuki's skill is not placed here",
    "留着的是原来的东西，Yuki 的技能没有放进来",
  ],
  libraryCopyHint: [
    "A copy does not follow the source. It is written again when the skill is saved or updated",
    "副本不会自动跟随原件变化，技能保存或更新时会重新写一份",
  ],
  libraryProjects: ["Projects", "项目"],
  libraryActions: ["Actions", "操作"],
  libraryEditFile: ["Edit SKILL.md", "编辑 SKILL.md"],
  libraryCheckUpdates: ["Check for updates", "检查更新"],
  libraryCheck: ["Check", "检查"],
  libraryNotChecked: ["Not checked yet", "还没有检查过"],
  libraryUpdateCurrent: ["Up to date", "已是最新"],
  libraryUpdateAvailable: ["An update is ready", "有可用的更新"],
  libraryUpdateGone: [
    "It is no longer in the repository",
    "仓库里已经没有它了",
  ],
  libraryUpdateFailed: ["The check failed", "检查失败"],
  libraryUpdateEditedTitle: [
    "Replace the copy changed here?",
    "替换在这里改过的这一份？",
  ],
  libraryUpdateEditedBody: [
    "What was changed goes to the backups first. Then the update takes its place",
    "改过的这一份会先放进备份，再换成更新后的",
  ],
  libraryRemove: ["Remove skill", "移除技能"],
  libraryRemoveTitle: ["Remove {{name}}?", "移除 {{name}}？"],
  libraryRemoveBodyRuntime: [
    "Remove this skill and its Yuki-created links on this machine. Original files in other folders stay untouched",
    "将移除此技能及 Yuki 在这台主机上创建的软链。其他目录中的原件保持不动",
  ],
  libraryRemoveBody: [
    "It leaves Yuki and every agent it was placed for. What Yuki did not put there stays",
    "它会从 Yuki 和放过它的每个智能体那里拿走。不是 Yuki 放的东西不动",
  ],
  libraryMissingNote: [
    "Its folder is gone from disk. Add it again, or remove it here",
    "它的文件夹已经不在磁盘上了。重新添加，或在这里移除",
  ],
  libraryUnreadableNote: [
    "The top of SKILL.md could not be read, so it goes by its folder's name and says nothing of itself",
    "SKILL.md 开头的部分读不出来，名字取的是文件夹名，也没有描述",
  ],
  // The editor.
  libraryEditorHint: [
    "What the skill is called is read again from the file when it is saved",
    "保存时会重新从文件里读技能的名字",
  ],
  librarySaved: ["SKILL.md saved", "SKILL.md 已保存"],
  // The project page's section.
  libraryProjectEmpty: ["No skills given yet", "还没有给技能"],
  libraryProjectRemote: [
    "Skills are given to projects on this computer only",
    "只能给这台电脑上的项目添加技能",
  ],
  libraryProjectNoLibrary: [
    "This host has no skill library",
    "这台主机不支持技能管理",
  ],
  libraryProjectPickTitle: [
    "Add a skill to {{project}}",
    "给 {{project}} 添加技能",
  ],
  libraryProjectPickEmpty: [
    "Every skill of the library is already given",
    "资源库里的技能都已经给了这个项目",
  ],
  libraryProjectPickNone: ["No skills yet", "还没有技能"],
  libraryRemoveFromProject: [
    "Remove {{name}} from this project",
    "从这个项目移除 {{name}}",
  ],
  // Refusal messages.
  skillRefusalNameTaken: [
    "A skill named {{name}} already exists",
    "已经有叫 {{name}} 的技能",
  ],
  skillRefusalNameTakenUnnamed: [
    "A skill of that name already exists",
    "已经有同名的技能",
  ],
  skillRefusalNameUnusable: [
    "That name cannot be the name of a skill's folder",
    "这个名字不能当技能文件夹的名字",
  ],
  skillRefusalNotAFolder: ["{{path}} is not a folder", "{{path}} 不是文件夹"],
  skillRefusalNotAFolderUnnamed: ["That is not a folder", "这不是文件夹"],
  skillRefusalNoSkill: ["{{path}} has no SKILL.md", "{{path}} 里没有 SKILL.md"],
  skillRefusalNoSkillUnnamed: ["It has no SKILL.md", "里面没有 SKILL.md"],
  skillRefusalGitAddress: ["That is not a git address", "这不是一个 git 地址"],
  skillRefusalGitFailed: ["Git could not fetch it", "git 没能取下来"],
  skillRefusalNotFound: [
    "That skill is no longer available",
    "这个技能已经不在了",
  ],
  skillRefusalNotGit: ["It did not come from git", "它不是从 git 来的"],
  skillRefusalEdited: [
    "It was changed locally. Look at it again, then update. The changed copy goes to backups",
    "它在本地被改过。看过再更新，改过的那份会放进备份",
  ],
  skillRefusalRemoteProject: [
    "That project is on another machine. Its skills are given there",
    "那个项目在另一台机器上，技能要在那边给",
  ],
  skillRefusalMissing: [
    "The skill's folder is gone from disk",
    "技能的文件夹已经不在磁盘上了",
  ],
  // Creating / searching / updating.
  libraryNew: ["New skill", "新建技能"],
  libraryNewName: ["Name", "名字"],
  libraryNewPlaceholder: ["release-notes", "release-notes"],
  libraryNewDescription: ["What it is for", "它是做什么的"],
  libraryNewDescriptionPlaceholderRuntime: [
    "What this skill does",
    "这个技能能做什么",
  ],
  libraryNewDescriptionPlaceholder: [
    "One line, said to the agents that can use it",
    "一句话，会说给能用它的智能体",
  ],
  libraryNewHint: [
    "Creates a skill folder with a SKILL.md; edit the rest in the editor",
    "会建好文件夹和包含这两项的 SKILL.md，其余的在编辑器里写",
  ],
  libraryMake: ["Make skill", "创建技能"],
  librarySearch: ["Search skills", "搜索技能"],
  librarySearchNothing: ["No skill matches", "没有相符的技能"],
  libraryWhereField: ["Where to look", "去哪里找"],
  libraryWherePlaceholder: [
    "A folder, owner/repo, or a repository's address",
    "文件夹、owner/repo 或仓库的地址",
  ],
  libraryFind: ["Find", "查找"],
  libraryFoundIn: [
    "{{count}} found in {{where}}",
    "在 {{where}} 里找到 {{count}} 个",
  ],
  libraryAlreadyIn: ["Already in the library", "已经在资源库里"],
  libraryAddCount: ["Add {{count}} skills", "添加 {{count}} 个技能"],
  librarySourceNew: ["Made here", "在这里新建的"],
  libraryCheckAll: ["Check for updates", "检查全部更新"],
  libraryUpdatesReady: [
    "{{count}} with an update ready",
    "{{count}} 个技能有更新",
  ],
  libraryUpdateAll: ["Update {{count}}", "更新 {{count}} 个"],
  libraryNotCheckedAll: ["Updates are not checked yet", "还没检查过更新"],
  libraryUpToDate: ["Every skill is up to date", "都是最新的"],
  libraryNotUpdatedNote: [
    "Each of these is opened by pressing it, and updated from there",
    "点开它，在里面更新",
  ],
  libraryNoneForAgent: ["{{agent}} has no skill", "{{agent}} 没有技能"],
  librarySearchRegistry: ["Search skills.sh", "搜索 skills.sh"],
  libraryDiscoverNothing: [
    "Nothing listed. Search for what you need",
    "没有列出什么。搜一搜要用的",
  ],
  libraryInstalls: ["{{count}} installs", "{{count}} 次安装"],
  // The skill's folder.
  libraryFiles: ["The skill's folder", "技能文件夹"],
  libraryFileEdit: ["Edit {{path}}", "编辑 {{path}}"],
  libraryFileRead: ["Read {{path}}", "阅读 {{path}}"],
  libraryFileReadOnly: [
    "Read only: only SKILL.md can be edited here",
    "只读：这里只能编辑 SKILL.md",
  ],
  libraryNoFiles: ["Only SKILL.md is in it", "里面只有 SKILL.md"],
} as const;
