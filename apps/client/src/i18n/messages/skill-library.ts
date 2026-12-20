// Settings › Skills: the host's library of skills, each a folder with a `SKILL.md`, ticked for
// agents and placed in the skills folder each runtime already reads (docs/DESIGN.md §13).
export const skillLibraryMessages = {
  // The pane.
  libraryHintRuntime: [
    "Select runtimes to install skills on this machine",
    "选择运行时，将技能安装到这台主机",
  ],
  libraryHint: [
    "Keep skills in one place and tick the agents whose new sessions read them",
    "技能放在一处，勾上要用它的智能体，新会话就能读到",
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
  libraryEmptyTitle: ["No skills in the library yet", "资源库里还没有技能"],
  libraryEmptyHintRuntime: [
    "Create a skill or import from a folder or Git repository",
    "新建技能，或从文件夹或 Git 仓库导入",
  ],
  libraryEmptyHint: [
    "Add one from a folder or a repository, bring in one your agents already have, make a new one, or take one from Discover below",
    "从文件夹或仓库添加一个、带进智能体本来就有的、新建一个，或者从下面的「发现」里挑一个",
  ],
  libraryLoading: ["Loading skills…", "正在加载技能…"],
  libraryDidNotLoad: ["Skills didn't load", "技能没加载出来"],
  // A row of the list.
  librarySourceFolder: ["Local folder", "本地文件夹"],
  libraryNoAgents: ["No agent ticked", "未勾选智能体"],
  libraryNoDescription: ["No description", "没有描述"],
  // What in a skill asks to be looked at.
  libraryMarkEdited: ["Changed here", "在这里改过"],
  libraryMarkUpdate: ["Update ready", "有更新"],
  libraryMarkConflict: ["Conflict", "冲突"],
  libraryMarkCopy: ["Copy", "副本"],
  libraryMarkMissing: ["Folder gone", "文件夹不见了"],
  // The add dialog.
  libraryWayFolder: ["Local folder", "本地文件夹"],
  libraryWayGit: ["Git", "Git"],
  libraryFolderField: ["Folder", "文件夹"],
  libraryFolderPlaceholder: ["~/skills/my-skill", "~/skills/my-skill"],
  libraryFolderHint: [
    "A folder with a SKILL.md in it, on the computer the library is on",
    "里面有 SKILL.md 的文件夹，在资源库所在的电脑上",
  ],
  // The same folder browser that adds a project with, saying what it chooses for a skill.
  libraryChosenNote: [
    "Copies into the library · {{path}}",
    "将复制进资源库 · {{path}}",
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
  // Of the two fields above it.
  libraryGitOptionalHint: [
    "Both are optional. Left empty, the repository's top folder is taken at its current head",
    "两项都可不填。留空就取仓库的顶层文件夹和它当前的分支",
  ],
  // The skill dialog.
  libraryAgentsHintRuntime: [
    "New sessions read skills from the selected runtime folders",
    "新会话会从选中的运行时目录读取技能",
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
    "What stands there was kept. The library's skill is not placed here",
    "留着的是原来的东西，资源库里的技能没有放进来",
  ],
  libraryCopyHint: [
    "A copy does not follow the library. It is written again when the skill is saved or updated",
    "副本不会跟着资源库变，技能保存或更新时会重新写一份",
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
    "What was changed in the library goes to the backups first. Then the update takes its place",
    "资源库里改过的这一份会先放进备份，再换成更新后的",
  ],
  libraryRemove: ["Remove skill", "移除技能"],
  libraryRemoveTitle: ["Remove {{name}}?", "移除 {{name}}？"],
  libraryRemoveBodyRuntime: [
    "Remove this skill from the library and its runtime folders on this machine",
    "从这台主机的资源库和已安装的运行时目录中移除此技能",
  ],
  libraryRemoveBody: [
    "It leaves the library and every agent it was placed for. What Yuki did not put there stays",
    "它会从资源库和放过它的每个智能体那里拿走。不是 Yuki 放的东西不动",
  ],
  libraryMissingNote: [
    "Its folder is gone from the library. Add it again, or remove it here",
    "它的文件夹已经不在资源库里了。重新添加，或在这里移除",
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
    "这台主机没有资源库",
  ],
  libraryProjectPickTitle: [
    "Add a skill to {{project}}",
    "给 {{project}} 添加技能",
  ],
  libraryProjectPickEmpty: [
    "Every skill of the library is already given",
    "资源库里的技能都已经给了这个项目",
  ],
  libraryProjectPickNone: [
    "The library has no skills yet",
    "资源库里还没有技能",
  ],
  libraryRemoveFromProject: [
    "Remove {{name}} from this project",
    "从这个项目移除 {{name}}",
  ],
  // What the host refuses, by its code (services/skill-refusal.ts). Where the host left out the
  // name it would have given, the same is said without it.
  skillRefusalNameTaken: [
    "A skill named {{name}} is already in the library",
    "资源库里已经有叫 {{name}} 的技能",
  ],
  skillRefusalNameTakenUnnamed: [
    "A skill of that name is already in the library",
    "资源库里已经有同名的技能",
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
    "It is not in the library any more",
    "它已经不在资源库里了",
  ],
  skillRefusalNotGit: ["It did not come from git", "它不是从 git 来的"],
  skillRefusalEdited: [
    "It was changed in the library. Look at it again, then update. The changed copy goes to the backups",
    "它在资源库里被改过。看过再更新，改过的那份会放进备份",
  ],
  skillRefusalRemoteProject: [
    "That project is on another machine. Its skills are given there",
    "那个项目在另一台机器上，技能要在那边给",
  ],
  skillRefusalMissing: [
    "The skill's folder is gone from the library",
    "技能的文件夹已经不在资源库里了",
  ],
  // The library as one library (docs/DESIGN.md §17): what is added to it, and from where.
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
    "A folder is made in the library with a SKILL.md that says this much; the rest is written in the editor",
    "资源库里会建好文件夹和写了这两项的 SKILL.md，其余的在编辑器里写",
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
  libraryAlreadyIn: ["Already in the library", "资源库里已经有了"],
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
  libraryInAgentsRuntime: ["Installed on this machine", "主机上已有的技能"],
  libraryInAgents: ["In your agents", "智能体自己就有的"],
  libraryInAgentsHintRuntime: [
    "Import skills from runtime folders and leave links in their place",
    "从运行时目录导入技能，并在原处保留链接",
  ],
  libraryInAgentsHint: [
    "Skills in the agents' own skills folders. Brought in, the library keeps it and a link stands where it was",
    "在各智能体自己的技能目录里。带进来后由资源库保管，原地换成链接",
  ],
  libraryBringIn: ["Bring in", "带进来"],
  libraryBringAllIn: ["Bring all in", "全部带进来"],
  // Said in the picker of an agent that already reads it.
  libraryReadsIt: [
    "Reads it in its own skills folder",
    "本来就能在自己的技能目录里读到",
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
    "Read only: the skill's own file is the one that is edited",
    "只读：能改的只有技能自己的那个文件",
  ],
  libraryNoFiles: ["Only SKILL.md is in it", "里面只有 SKILL.md"],
} as const;
