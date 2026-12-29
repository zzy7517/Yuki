import { describe, expect, it } from "vitest";
import {
  mcpCanonicalStdio,
  mcpClusterFound,
  mcpCompareDefs,
  mcpDiskWriteDecision,
  mcpIsManagedKey,
  mcpMatchCatalog,
  mcpOwnsFile,
  mcpPlanRemove,
  mcpPlanSync,
  mcpResolveTargets,
  mcpSameDefinition,
  mcpSameLaunch,
  mcpStripJsonc,
  mcpTomlIncompleteFilter,
  mcpTomlStripServer,
  skillAsFolderName,
  skillClassifyStanding,
  skillDedupNative,
  skillExcludeBlock,
  skillExcludePattern,
  skillIdentityOf,
  skillKeptSurvivors,
  skillPlaceStep,
  skillPlacementViewState,
  skillPlanNativeSync,
  skillPlanPlacements,
  skillPreviewEntryCheck,
  skillPreviewPathCheck,
  skillReadFrontMatter,
  skillRetractAction,
  skillSameFolder,
  skillUpdateDecision,
  type NativeMcpDef,
} from "../src/runtime.mjs";

describe("L1 MCP Blood rules (native/core/machine_library_mcp.blood)", () => {
  it("strips JSONC comments and trailing commas while preserving quoted URLs and escapes", () => {
    const raw = `{
      // line comment
      "url": "https://example.com/*keep*/",
      "escaped": "a\\"//b",
      /* block comment */
      "list": [1, 2, /* trailing */ ],
    }`;
    expect(JSON.parse(mcpStripJsonc(raw))).toEqual({
      url: "https://example.com/*keep*/",
      escaped: 'a"//b',
      list: [1, 2],
    });
  });

  it("canonicalizes Windows stdio wrappers and distinguishes launch vs full definition", () => {
    expect(
      mcpCanonicalStdio("cmd.exe", ["/C", "npx.cmd", "-y", "@scope/mcp"]),
    ).toEqual({
      command: "npx",
      args: ["-y", "@scope/mcp"],
    });
    // Commands with path separators keep their suffix.
    expect(
      mcpCanonicalStdio(String.raw`C:\tools\srv.exe`, ["--port", "3000"]),
    ).toEqual({
      command: String.raw`C:\tools\srv.exe`,
      args: ["--port", "3000"],
    });
    expect(mcpCanonicalStdio(null, ["a"])).toEqual({
      command: null,
      args: ["a"],
    });

    const base: NativeMcpDef = {
      transport: "stdio",
      command: "npx",
      args: ["-y", "pkg"],
      url: null,
      env: { A: "1", B: "2" },
      headers: {},
    };
    const winWrapped: NativeMcpDef = {
      transport: "stdio",
      command: "cmd",
      args: ["/c", "npx.BAT", "-y", "pkg"],
      url: null,
      env: { B: "2", A: "1" },
      headers: {},
    };
    const diffEnv: NativeMcpDef = {
      ...base,
      env: { A: "1", B: "999" },
    };
    const diffArgOrder: NativeMcpDef = {
      ...base,
      args: ["pkg", "-y"],
    };
    const httpA: NativeMcpDef = {
      transport: "http",
      command: null,
      args: [],
      url: " https://api.example.com/mcp ",
      headers: { X: "1" },
    };
    const httpB: NativeMcpDef = {
      transport: "http",
      command: null,
      args: [],
      url: "https://api.example.com/mcp",
      headers: { X: "2" },
    };

    expect(mcpSameLaunch(base, winWrapped)).toBe(true);
    expect(mcpSameDefinition(base, winWrapped)).toBe(true);
    expect(mcpSameLaunch(base, diffEnv)).toBe(true);
    expect(mcpSameDefinition(base, diffEnv)).toBe(false);
    expect(mcpSameLaunch(base, diffArgOrder)).toBe(false);
    expect(mcpSameLaunch(httpA, httpB)).toBe(true);
    expect(mcpSameDefinition(httpA, httpB)).toBe(false);

    const batch = mcpCompareDefs(
      [base, winWrapped, diffEnv, diffArgOrder],
      [
        [0, 1],
        [0, 2],
        [0, 3],
      ],
    );
    expect(batch).toEqual([
      { sameLaunch: true, sameDefinition: true },
      { sameLaunch: true, sameDefinition: false },
      { sameLaunch: false, sameDefinition: false },
    ]);
  });

  it("deduplicates same-runtime entries, picks majority cluster, and tie-breaks first-seen", () => {
    const defA: NativeMcpDef = {
      transport: "stdio",
      command: "srv-a",
      args: [],
      url: null,
    };
    const defB: NativeMcpDef = {
      transport: "stdio",
      command: "srv-b",
      args: [],
      url: null,
    };
    // Majority cluster wins even if seen second; same-runtime dup ignored; skipped excluded.
    const groups = mcpClusterFound([
      { name: "db", runtime: "claude", def: defA },
      { name: "db", runtime: "claude", def: defB }, // dup same runtime -> dropped
      { name: "db", runtime: "codex", def: defB },
      { name: "db", runtime: "cursor", def: defB },
      { name: "db", runtime: "qwen", def: defA, skip: true }, // Yuki-applied -> skipped
      // Tie: 1 vs 1 -> first-seen wins
      { name: "tie", runtime: "claude", def: defA },
      { name: "tie", runtime: "codex", def: defB },
    ]);
    expect(groups).toEqual([
      { primaryIndex: 2, fromIndices: [2, 3], otherIndices: [0] },
      { primaryIndex: 5, fromIndices: [5], otherIndices: [6] },
    ]);
  });

  it("matches catalog rows by same-name (native + diff) and different-name ONLY on identical definition", () => {
    const shared: NativeMcpDef = {
      transport: "stdio",
      command: "npx",
      args: ["-y", "tool"],
      url: null,
      env: { TOKEN: "s1" },
    };
    const diffEnv: NativeMcpDef = {
      ...shared,
      env: { TOKEN: "s2" },
    };
    const res = mcpMatchCatalog(
      [{ name: "my-tool", def: shared }],
      [
        // Same name: primary matches, other differs -> both consumed, split native vs diff
        {
          name: "my-tool",
          def: shared,
          from: [{ runtime: "claude" }],
          others: [{ runtime: "codex", def: diffEnv }],
        },
        // Different name, identical definition -> consumed as native
        {
          name: "alias-same",
          def: shared,
          from: [{ runtime: "cursor" }],
          others: [],
        },
        // Different name, same launch but DIFFERENT env -> NOT consumed, NOT diff
        {
          name: "alias-diff-env",
          def: diffEnv,
          from: [{ runtime: "qwen" }],
          others: [],
        },
      ],
    );
    expect(res.rowMatches).toEqual([
      {
        nativeOrigins: [
          { foundIndex: 0, isOther: false, localIndex: 0 },
          { foundIndex: 1, isOther: false, localIndex: 0 },
        ],
        diffOrigins: [{ foundIndex: 0, isOther: true, localIndex: 0 }],
      },
    ]);
    expect(res.consumedFrom).toEqual([[true], [true], [false]]);
    expect(res.consumedOthers).toEqual([[true], [], []]);
  });

  it("flags truncated TOML sections as unread, keeps complete entries, and refuses overwrite", () => {
    expect(
      mcpTomlIncompleteFilter({
        isArray: false,
        openHeader: undefined,
        rowNames: ["a", "b"],
      }),
    ).toEqual({ keep: [true, true], unread: false, refuseOverwrite: false });

    expect(
      mcpTomlIncompleteFilter({
        isArray: false,
        openHeader: ["mcp_servers", "cut"],
        rowNames: ["whole", "cut"],
      }),
    ).toEqual({ keep: [true, false], unread: true, refuseOverwrite: true });

    expect(
      mcpTomlIncompleteFilter({
        isArray: true,
        openHeader: ["mcp_servers"],
        rowNames: ["notes", "half"],
      }),
    ).toEqual({ keep: [true, false], unread: true, refuseOverwrite: true });
  });

  it("strips TOML server sections and sub-tables while preserving comments and formatting", () => {
    const raw = [
      "# header",
      'model = "gpt-5"',
      "",
      '[mcp_servers."my.srv"] # inline comment',
      'command = "npx"',
      '[mcp_servers."my.srv".env]',
      'KEY = "val"',
      "",
      "[mcp_servers.keep]",
      'command = "uvx"',
      "",
    ].join("\n");
    const stripped = mcpTomlStripServer(raw, "my.srv");
    expect(stripped.removed).toBe(true);
    expect(stripped.text).toBe(
      [
        "# header",
        'model = "gpt-5"',
        "",
        "[mcp_servers.keep]",
        'command = "uvx"',
        "",
      ].join("\n"),
    );
  });

  it("plans MCP sync/remove enforcing postmortem 075 ownership & managed key preservation", () => {
    expect(mcpOwnsFile(true, true, true, true)).toBe(true);
    expect(mcpOwnsFile(true, true, true, false)).toBe(false);
    expect(mcpOwnsFile(true, false, true, true)).toBe(false);

    expect(
      mcpResolveTargets([
        { isRuntimePrefix: true, onPrimaryMachine: true, runtime: "claude" },
        { isRuntimePrefix: false, onPrimaryMachine: true, runtime: "claude" },
        { isRuntimePrefix: false, onPrimaryMachine: false, runtime: "codex" },
        { isRuntimePrefix: false, onPrimaryMachine: true, runtime: "cursor" },
      ]),
    ).toEqual(["claude", "cursor"]);

    const plan = mcpPlanSync({
      rowEnabled: true,
      existing: [
        // Still wanted & owns -> keep
        {
          runtime: "claude",
          nameMatchesRow: true,
          primaryExists: true,
          primaryWritable: true,
          fileMatchesPrimary: true,
        },
        // Unchecked, path switched -> error_location_changed (retain record!)
        {
          runtime: "codex",
          nameMatchesRow: true,
          primaryExists: true,
          primaryWritable: true,
          fileMatchesPrimary: false,
        },
        // Renamed, owns -> delete_and_forget
        {
          runtime: "cursor",
          nameMatchesRow: false,
          primaryExists: true,
          primaryWritable: true,
          fileMatchesPrimary: true,
        },
      ],
      wanted: [
        // Updating Yuki-owned entry
        {
          runtime: "claude",
          nativeOwned: false,
          hasOwnershipRecord: true,
          ownerSameServer: true,
          ownerFileMatchesPrimary: true,
          primaryExists: true,
          primaryWritable: true,
        },
        // Path changed for owned entry -> never claim!
        {
          runtime: "opencode",
          nativeOwned: false,
          hasOwnershipRecord: true,
          ownerSameServer: true,
          ownerFileMatchesPrimary: false,
          primaryExists: true,
          primaryWritable: true,
        },
        // User-owned native entry
        {
          runtime: "qwen",
          nativeOwned: true,
          hasOwnershipRecord: false,
          ownerSameServer: false,
          ownerFileMatchesPrimary: false,
          primaryExists: true,
          primaryWritable: true,
        },
        // Read-only discovery format (Vibe)
        {
          runtime: "vibe",
          nativeOwned: false,
          hasOwnershipRecord: false,
          ownerSameServer: false,
          ownerFileMatchesPrimary: false,
          primaryExists: true,
          primaryWritable: false,
        },
        // Unowned writable -> check disk right before write
        {
          runtime: "antigravity",
          nativeOwned: false,
          hasOwnershipRecord: false,
          ownerSameServer: false,
          ownerFileMatchesPrimary: false,
          primaryExists: true,
          primaryWritable: true,
        },
      ],
    });
    expect(plan.withdraw).toEqual([
      "keep",
      "error_location_changed",
      "delete_and_forget",
    ]);
    expect(plan.apply).toEqual([
      "write_and_record",
      "error_location_changed",
      "skip_native_owned",
      "skip_readonly",
      "check_disk_then_write",
    ]);

    expect(
      mcpPlanRemove([
        {
          primaryExists: true,
          primaryWritable: true,
          fileMatchesPrimary: true,
        },
        {
          primaryExists: true,
          primaryWritable: true,
          fileMatchesPrimary: false,
        },
      ]),
    ).toEqual(["delete_and_forget", "error_location_changed"]);

    expect(mcpDiskWriteDecision(false, false, false)).toBe("write");
    expect(mcpDiskWriteDecision(false, true, true)).toBe("preserve_user_owned");
    expect(mcpDiskWriteDecision(false, true, false)).toBe("conflict");
    expect(mcpDiskWriteDecision(true, false, false)).toBe("unreadable");

    expect(mcpIsManagedKey("customUserFlag", "claude", "stdio")).toBe(false);
    expect(mcpIsManagedKey("command", "claude", "stdio")).toBe(true);
    expect(mcpIsManagedKey("oauth", "codex", "stdio")).toBe(true);
    expect(mcpIsManagedKey("oauth", "claude", "stdio")).toBe(false);
    expect(mcpIsManagedKey("cwd", "codex", "http")).toBe(true);
    expect(mcpIsManagedKey("cwd", "codex", "stdio")).toBe(false);
  });

  it("fails closed on unknown transport codes", () => {
    expect(() =>
      mcpSameLaunch(
        { transport: "bogus", command: "x", args: [], url: null },
        { transport: "stdio", command: "x", args: [], url: null },
      ),
    ).toThrow(RangeError);
  });
});

describe("L2 Skills Blood rules (native/core/machine_library_skills.blood)", () => {
  it("rejects Unicode line breaks in inline frontmatter scalars", () => {
    for (const separator of ["\u2028", "\u2029"]) {
      const doc = `---\nname: a${separator}b\n---\n`;
      expect(skillReadFrontMatter(doc).readable).toBe(false);
    }
  });

  it("parses frontmatter scalars, folded/literal blocks, YAML escapes, and rejects unreadable headers", () => {
    expect(
      skillReadFrontMatter(
        '\uFEFF---\r\nname: "demo"\r\ndescription: "Line1\\n\\u00e9\\U0001F680"\r\n---\r\n# body',
      ),
    ).toEqual({
      readable: true,
      name: "demo",
      description: "Line1\né🚀",
    });

    expect(
      skillReadFrontMatter(
        "---\nname: docx\ndescription: >\n  hello\n  world\n\n  next\n---\n",
      ),
    ).toEqual({
      readable: true,
      name: "docx",
      description: "hello world\nnext",
    });

    // Unreadable cases
    expect(skillReadFrontMatter("---\nname: docx\n").readable).toBe(false);
    expect(skillReadFrontMatter("---\nname:\tdocx\n---\n").readable).toBe(
      false,
    );
    expect(
      skillReadFrontMatter("---\nname: docx\ndescription: a: b\n---\n")
        .readable,
    ).toBe(false);
    expect(
      skillReadFrontMatter("---\nname: docx\ntags: [a, b]\n---\n").readable,
    ).toBe(false);
  });

  it("sanitizes folder names with surrogate-pair awareness and Unicode fallback", () => {
    expect(skillAsFolderName("a🚀b")).toBe("a-b");
    expect(
      skillIdentityOf(
        "---\nname: CTF•密码学\ndescription: crypto\n---\n",
        "ctf-tools",
      ),
    ).toEqual({
      name: "ctf-tools",
      description: "crypto",
      frontmatter: "ok",
    });
    expect(skillIdentityOf("---\nname: v2.0\n---\n", "folder")).toEqual({
      name: "v2-0",
      description: "",
      frontmatter: "ok",
    });
    expect(skillIdentityOf("# no fm", "")).toBeUndefined();
  });

  it("deduplicates native skills by realpath while keeping same-name different-source separate", () => {
    const groups = skillDedupNative(
      [
        {
          where: "claude",
          targetPathKey: "/h/.claude/skills/foo",
          realPathKey: "/real/src-1",
          isWithinShared: false,
          skipAppliedOurs: false,
          skipCatalogTaken: false,
          skipLibraryOrCatalogCopy: false,
        },
        {
          where: "agents",
          targetPathKey: "/h/.agents/skills/foo",
          realPathKey: "/real/src-1",
          isWithinShared: true,
          skipAppliedOurs: false,
          skipCatalogTaken: false,
          skipLibraryOrCatalogCopy: false,
        },
        // Same skill name, DIFFERENT realpath -> MUST stay separate!
        {
          where: "cursor",
          targetPathKey: "/h/.cursor/skills/foo",
          realPathKey: "/real/src-2",
          isWithinShared: false,
          skipAppliedOurs: false,
          skipCatalogTaken: false,
          skipLibraryOrCatalogCopy: false,
        },
        // Yuki-applied link -> skipped!
        {
          where: "codex",
          targetPathKey: "/h/.codex/skills/foo",
          realPathKey: "/real/src-1",
          isWithinShared: false,
          skipAppliedOurs: true,
          skipCatalogTaken: false,
          skipLibraryOrCatalogCopy: false,
        },
      ],
      [
        { runtime: "claude", readsShared: false },
        { runtime: "codex", readsShared: true },
        { runtime: "cursor", readsShared: true },
      ],
    );
    expect(groups).toHaveLength(2);
    expect(groups[0]).toEqual({
      firstEntryIndex: 0,
      inShared: true,
      placeIndices: [0, 1],
      nativeRuntimes: ["claude"],
      sharedRuntimes: ["codex", "cursor"],
    });
    expect(groups[1]).toEqual({
      firstEntryIndex: 2,
      inShared: false,
      placeIndices: [2],
      nativeRuntimes: ["cursor"],
      sharedRuntimes: [],
    });

    expect(
      skillPlanNativeSync({
        nativeRuntimes: ["claude"],
        sharedRuntimes: ["codex"],
        wantedRuntimes: ["claude", "codex", "opencode", "unknown-rt"],
        rootRuntimes: ["claude", "codex", "opencode"],
        appliedRuntimes: ["codex", "qwen", "opencode"],
      }),
    ).toEqual({
      // codex is now covered via shared, qwen is no longer wanted -> retract both; keep opencode
      retractIndices: [0, 1],
      // claude & codex covered, unknown-rt has no root -> place opencode only
      placeRuntimes: ["opencode"],
    });
  });

  it("plans single placement for multi-agent runtime, skips shared dir & cross-machine, and edits git exclude", () => {
    const plan = skillPlanPlacements({
      agents: [
        {
          isRuntimePrefix: false,
          exists: true,
          onPrimaryMachine: true,
          runtime: "claude",
        },
        {
          isRuntimePrefix: false,
          exists: true,
          onPrimaryMachine: true,
          runtime: "claude",
        },
        {
          isRuntimePrefix: true,
          exists: true,
          onPrimaryMachine: true,
          runtime: "codex",
        },
        {
          isRuntimePrefix: false,
          exists: true,
          onPrimaryMachine: false,
          runtime: "cursor",
        },
        {
          isRuntimePrefix: false,
          exists: false,
          onPrimaryMachine: false,
          runtime: undefined,
        },
      ],
      roots: [
        { runtime: "claude", readsShared: false },
        { runtime: "codex", readsShared: true },
        { runtime: "cursor", readsShared: false },
      ],
      inShared: true,
      projects: [
        { exists: true, localDirCount: 2 },
        { exists: true, localDirCount: 0 },
        { exists: false, localDirCount: 0 },
      ],
    });
    expect(plan.liveAgentMask).toEqual([true, true, true, true, false]);
    expect(plan.userPlacements).toEqual([
      { rootIndex: 0, agentIndices: [0, 1] },
    ]);
    expect(plan.projectMask).toEqual([true, false, false]);

    expect(
      skillKeptSurvivors(true, [
        { state: "linked" },
        { state: "conflict", conflict: "folder" },
        { state: "error" },
      ]),
    ).toEqual([false, true, true]);

    expect(skillExcludePattern("#dir/[a]* ")).toBe(String.raw`\#dir/\[a\]\*\ `);
    const withEntries = skillExcludeBlock("*.local\n", "sub/", [
      ".claude/skills/docx",
    ]);
    expect(withEntries).toBe(
      "*.local\n\n# yuki:skills:begin\nsub/.claude/skills/docx\n# yuki:skills:end\n",
    );
    expect(skillExcludeBlock(withEntries, "sub/", [])).toBe("*.local\n");
  });

  it("enforces standing, copy-conflict staging (PM 103), preview symlink guard (PM 086), and updates", () => {
    expect(
      skillSameFolder(String.raw`\\?\C:\Foo`, String.raw`c:\foo`, true),
    ).toBe(true);
    expect(skillSameFolder("/a/Foo", "/a/foo", false)).toBe(false);

    expect(
      skillClassifyStanding({
        lstatKind: "symlink",
        linkReadOk: true,
        linkMatchesLibrary: true,
      }),
    ).toEqual({ state: "linked" });
    expect(
      skillClassifyStanding({
        lstatKind: "symlink",
        linkReadOk: true,
        linkMatchesLibrary: false,
      }),
    ).toEqual({ state: "conflict", conflict: "link" });
    expect(
      skillClassifyStanding({
        lstatKind: "dir",
        markerState: "ok",
        markerIdMatches: true,
      }),
    ).toEqual({ state: "copied" });
    expect(
      skillClassifyStanding({
        lstatKind: "dir",
        markerState: "ok",
        markerIdMatches: false,
      }),
    ).toEqual({ state: "conflict", conflict: "folder" });

    expect(
      skillPlacementViewState({ state: "conflict", conflict: "file" }, true),
    ).toEqual({ state: "kept", conflict: null, detailKind: "none" });
    expect(skillPlacementViewState({ state: "absent" }, false)).toEqual({
      state: "error",
      conflict: null,
      detailKind: "nothing_there",
    });

    // Postmortem 103
    expect(
      skillPlaceStep({
        phase: "preflight",
        standing: { state: "copied" },
        rewrite: true,
        libraryOk: true,
        hasAside: false,
      }),
    ).toBe("error_backup_required");
    expect(
      skillPlaceStep({
        phase: "pre_publish",
        standing: { state: "conflict", conflict: "folder" },
      }),
    ).toBe("return_standing");
    expect(skillRetractAction({ state: "conflict", conflict: "link" })).toBe(
      "noop",
    );
    expect(skillRetractAction({ state: "linked" })).toBe("unlink");
    expect(skillRetractAction({ state: "copied" })).toBe("backup_copy");

    // Postmortem 086
    expect(skillPreviewPathCheck("../etc/passwd")).toBe("bad_path");
    expect(skillPreviewPathCheck("sub/guide.md")).toBe("ok");
    expect(
      skillPreviewEntryCheck({
        isLeaf: false,
        exists: true,
        isSymlink: true,
        isDirectory: true,
        isFile: false,
      }),
    ).toBe("not_a_file");
    expect(
      skillPreviewEntryCheck({
        isLeaf: true,
        exists: true,
        isSymlink: false,
        isDirectory: false,
        isFile: true,
        sizeBytes: 300_000,
        maxBytes: 262_144,
      }),
    ).toBe("too_large");

    // Update decisions
    expect(
      skillUpdateDecision({
        mode: "look",
        hasSkillFile: true,
        hashMatches: true,
      }),
    ).toBe("current_advance_commit");
    expect(
      skillUpdateDecision({
        mode: "bring",
        isGit: true,
        edited: true,
        replaceEdited: false,
        hasHead: true,
        headMatchesCommit: false,
      }),
    ).toBe("refuse_edited");
  });
});
