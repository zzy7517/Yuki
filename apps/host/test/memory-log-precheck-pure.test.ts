import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { assert, describe, expect, it } from "vitest";
import { memoryEstimateTokens } from "@yuki/native";
import {
  type ExtractedTerm,
  MAX_CANDIDATE_TERMS,
  MAX_QUERY_SCAN_CHARS,
  extractPrecheckTerms,
  hasRecallCue,
  preparePrecheckQuery,
} from "../src/plugins/memory-log/terms";
import {
  type PrecheckCandidateEvent,
  type PrecheckCandidateInput,
  type PrecheckClue,
  type PrecheckTermHit,
  PRECHECK_DEFAULT_MAX_TOKENS,
  PRECHECK_MAX_TERM_DF,
  buildPrecheckSnippet,
  countIndependentHits,
  extractMandatoryIdentifiers,
  formatPrecheckClues,
  identifierIndex,
  materializePrecheckClue,
  rankPrecheckCandidates,
} from "../src/plugins/memory-log/precheck-rules";

function makeEvent(
  overrides: Partial<PrecheckCandidateEvent> & { id: number; content: string },
): PrecheckCandidateEvent {
  return {
    sessionId: "conv:hist-a",
    scope: "project-a",
    seq: overrides.id,
    ts: Date.UTC(2026, 11, 20, 14, 30, 0) + overrides.id * 1000,
    role: "assistant",
    kind: "assistant_msg",
    hasFullText: false,
    sessionTitle: "History",
    ...overrides,
  };
}

function makeTerm(
  term: string,
  start: number,
  end: number,
  overrides?: Partial<ExtractedTerm>,
): ExtractedTerm {
  return {
    term,
    normalized: term.toLowerCase(),
    start,
    end,
    isEntity: false,
    mode: "u61",
    ...overrides,
  };
}

function collectImportSpecifiers(relPath: string): string[] {
  const filePath = fileURLToPath(new URL(relPath, import.meta.url));
  const source = readFileSync(filePath, "utf8");
  const sf = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.TS,
  );
  const specifiers: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node)) {
      const isDynamicImport =
        node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire =
        ts.isIdentifier(node.expression) && node.expression.text === "require";
      const arg = node.arguments[0];
      if (
        (isDynamicImport || isRequire) &&
        arg !== undefined &&
        ts.isStringLiteral(arg)
      ) {
        specifiers.push(arg.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return specifiers;
}

describe("memory-log pure precheck boundary & golden replay", () => {
  it("keeps terms.ts and precheck-rules.ts free of SQLite, Host, and Node I/O dependencies", () => {
    expect(
      collectImportSpecifiers("../src/plugins/memory-log/terms.ts"),
    ).toEqual(["@yuki/native"]);
    expect(
      collectImportSpecifiers(
        "../src/plugins/memory-log/precheck-rules.ts",
      ).toSorted(),
    ).toEqual(["./terms", "@yuki/native"]);
  });

  describe("query preparation & UTF-16 character offset semantics", () => {
    it("measures spans in UTF-16 code units relative to trimmed, 2000-unit capped, optionally URL-rewritten text", () => {
      const raw = "   帮我看看 🚀 苍穹网关玄武队列 的配置   ";
      const prepared = preparePrecheckQuery(raw, false);
      expect(prepared).toBe("帮我看看 🚀 苍穹网关玄武队列 的配置");

      const terms = extractPrecheckTerms(raw, false);
      expect(terms).toHaveLength(1);
      const main = terms[0];
      expect(main).toBeDefined();
      // Leading 3 spaces are stripped; "🚀" occupies 2 UTF-16 code units (surrogate pair).
      expect(main?.term).toBe("苍穹网关玄武队列");
      expect(main?.start).toBe(8);
      expect(main?.end).toBe(16);
      expect(prepared.slice(main?.start, main?.end)).toBe("苍穹网关玄武队列");
      expect(main?.mode).toBe("tri");
      expect(main?.isEntity).toBe(false);

      // Sub-term spans also index into the exact same UTF-16 prepared string.
      expect(main?.subTerms).toEqual([
        {
          term: "苍穹网关",
          normalized: "苍穹网关",
          start: 8,
          end: 12,
          isEntity: false,
          mode: "tri",
        },
        {
          term: "网关玄武",
          normalized: "网关玄武",
          start: 10,
          end: 14,
          isEntity: false,
          mode: "tri",
        },
        {
          term: "玄武队列",
          normalized: "玄武队列",
          start: 12,
          end: 16,
          isEntity: false,
          mode: "tri",
        },
        {
          term: "苍穹网",
          normalized: "苍穹网",
          start: 8,
          end: 11,
          isEntity: false,
          mode: "tri",
        },
        {
          term: "武队列",
          normalized: "武队列",
          start: 13,
          end: 16,
          isEntity: false,
          mode: "tri",
        },
      ]);
      for (const sub of main?.subTerms ?? []) {
        expect(prepared.slice(sub.start, sub.end)).toBe(sub.term);
      }
    });

    it("shifts UTF-16 offsets across ZWJ emoji sequences and counts Unicode code points in memoryEstimateTokens", () => {
      // "👨‍👩‍👧‍👦" is 7 Unicode code points and 11 UTF-16 code units.
      const zwj = "👨‍👩‍👧‍👦";
      expect(zwj.length).toBe(11);
      const query = `${zwj} ZephyrEngine`;
      const prepared = preparePrecheckQuery(query, false);
      const terms = extractPrecheckTerms(query, false);
      expect(terms).toEqual([
        {
          term: "ZephyrEngine",
          normalized: "zephyrengine",
          start: 12,
          end: 24,
          isEntity: true,
          mode: "u61",
        },
      ]);
      expect(prepared.slice(12, 24)).toBe("ZephyrEngine");

      // memoryEstimateTokens iterates code points (for...of), so 4 astral emoji = 4 other chars -> ceil(4/3.5) = 2
      // (whereas counting 8 UTF-16 code units would produce ceil(8/3.5) = 3).
      expect(memoryEstimateTokens("")).toBe(0);
      expect(memoryEstimateTokens("🚀🚀🚀🚀")).toBe(2);
      expect(memoryEstimateTokens("中文测试")).toBe(5);
      expect(memoryEstimateTokens("中文🚀test")).toBe(4);
    });

    it("rewrites http(s) URLs only when globalLeader=true and computes spans against post-rewrite text", () => {
      const query = "  以前 https://p1.cn:8443/v1/api 和 ZephyrEngine  ";
      const localPrepared = preparePrecheckQuery(query, false);
      expect(localPrepared).toBe(
        "以前 https://p1.cn:8443/v1/api 和 ZephyrEngine",
      );
      const localTerms = extractPrecheckTerms(query, false);
      expect(localTerms).toEqual([
        {
          term: "https://p1.cn:8443/v1/api",
          normalized: "https://p1.cn:8443/v1/api",
          start: 3,
          end: 28,
          isEntity: true,
          mode: "u61",
        },
        {
          term: "ZephyrEngine",
          normalized: "zephyrengine",
          start: 31,
          end: 43,
          isEntity: true,
          mode: "u61",
        },
      ]);
      for (const t of localTerms) {
        expect(localPrepared.slice(t.start, t.end)).toBe(t.term);
      }

      const leaderPrepared = preparePrecheckQuery(query, true);
      expect(leaderPrepared).toBe("以前 p1.cn v1/api 和 ZephyrEngine");
      const leaderTerms = extractPrecheckTerms(query, true);
      expect(leaderTerms).toEqual([
        {
          term: "p1.cn",
          normalized: "p1.cn",
          start: 3,
          end: 8,
          isEntity: true,
          mode: "u61",
        },
        {
          term: "v1/api",
          normalized: "v1/api",
          start: 9,
          end: 15,
          isEntity: true,
          mode: "u61",
        },
        {
          term: "ZephyrEngine",
          normalized: "zephyrengine",
          start: 18,
          end: 30,
          isEntity: true,
          mode: "u61",
        },
      ]);
      for (const t of leaderTerms) {
        expect(leaderPrepared.slice(t.start, t.end)).toBe(t.term);
      }
    });

    it("caps scan length at MAX_QUERY_SCAN_CHARS (2000 UTF-16 code units)", () => {
      const prefix = "a ".repeat(MAX_QUERY_SCAN_CHARS / 2); // 2000 UTF-16 code units
      const query = `${prefix}BeyondCapEntity_99`;
      expect(preparePrecheckQuery(query, false).length).toBe(
        MAX_QUERY_SCAN_CHARS,
      );
      expect(extractPrecheckTerms(query, false)).toEqual([]);

      const edgeQuery = `${"a ".repeat(996)}EdgeTok_123456`;
      const edgePrepared = preparePrecheckQuery(edgeQuery, false);
      expect(edgePrepared.length).toBe(MAX_QUERY_SCAN_CHARS);
      const edgeTerms = extractPrecheckTerms(edgeQuery, false);
      expect(edgeTerms).toEqual([
        {
          term: "EdgeTok_",
          normalized: "edgetok_",
          start: 1992,
          end: 2000,
          isEntity: true,
          mode: "u61",
        },
      ]);
    });
  });

  describe("golden term extraction across Chinese, English, mixed identifiers, quotes, URLs, emoji, and CLI commands", () => {
    it("extracts Chinese segments, caps long chunks to 12 chars, and limits 2-char CJK terms to 2", () => {
      const longCjk = "苍穹网关玄武队列朱雀路由白虎限流"; // 16 CJK chars
      const longTerms = extractPrecheckTerms(longCjk);
      expect(longTerms).toHaveLength(1);
      expect(longTerms[0]?.term).toBe("苍穹网关玄武队列朱雀路由");
      expect(longTerms[0]?.start).toBe(0);
      expect(longTerms[0]?.end).toBe(12);
      expect(
        longTerms[0]?.subTerms?.map((s) => [s.term, s.start, s.end]),
      ).toEqual([
        ["苍穹网关", 0, 4],
        ["网关玄武", 2, 6],
        ["玄武队列", 4, 8],
        ["队列朱雀", 6, 10],
        ["朱雀路由", 8, 12],
        ["苍穹网", 0, 3],
        ["雀路由", 9, 12],
      ]);

      // Short 2-char CJK terms use LIKE mode and cap at MAX_SHORT_CJK_TERMS = 2.
      const shortTerms = extractPrecheckTerms("玄武、青龙、白虎");
      expect(shortTerms.map((t) => [t.term, t.mode, t.start, t.end])).toEqual([
        ["玄武", "like", 0, 2],
        ["青龙", "like", 3, 5],
      ]);

      // Existing behavior: duplicate 2-char CJK still consumes a short-CJK slot before dedup.
      const dupShort = extractPrecheckTerms("玄武、玄武、青龙");
      expect(dupShort.map((t) => t.term)).toEqual(["玄武"]);
    });

    it("classifies English entities vs ordinary sentence-initial words and ignores stopwords and pure numbers", () => {
      const query =
        "Deploy Tailscale with MemoryLogStore FTS5 sha256 3ffcf808 k8s v2 2026";
      const terms = extractPrecheckTerms(query);
      expect(
        terms.map((t) => ({
          term: t.term,
          isEntity: t.isEntity,
          mode: t.mode,
          slice: query.slice(t.start, t.end),
        })),
      ).toEqual([
        { term: "Deploy", isEntity: false, mode: "u61", slice: "Deploy" },
        { term: "Tailscale", isEntity: true, mode: "u61", slice: "Tailscale" },
        {
          term: "MemoryLogStore",
          isEntity: true,
          mode: "u61",
          slice: "MemoryLogStore",
        },
        { term: "FTS5", isEntity: true, mode: "u61", slice: "FTS5" },
        { term: "sha256", isEntity: true, mode: "u61", slice: "sha256" },
        { term: "3ffcf808", isEntity: true, mode: "u61", slice: "3ffcf808" },
        { term: "k8s", isEntity: true, mode: "u61", slice: "k8s" },
      ]);

      // Sentence-initial capitalized word embedded in CJK IS an entity.
      const mixedCjk = extractPrecheckTerms("Deploy 苍穹网关");
      expect(mixedCjk.find((t) => t.term === "Deploy")?.isEntity).toBe(true);
    });

    it("handles mixed identifiers, trailing punctuation stripping, and #N differences by globalLeader", () => {
      const query =
        "review #1 #450 TASK-450 apps/host/src/precheck.ts. foo_bar:";
      const localTerms = extractPrecheckTerms(query, false);
      expect(localTerms.map((t) => [t.term, t.isEntity, t.mode])).toEqual([
        ["review", false, "u61"],
        ["#450", true, "tri"],
        ["TASK-450", true, "u61"],
        ["apps/host/src/precheck.ts", true, "u61"],
        ["foo_bar", true, "u61"],
      ]);

      const leaderTerms = extractPrecheckTerms(query, true);
      expect(leaderTerms.map((t) => [t.term, t.isEntity, t.mode])).toEqual([
        ["review", false, "u61"],
        ["#1", true, "u61"],
        ["#450", true, "tri"],
        ["TASK-450", true, "u61"],
        ["apps/host/src/precheck.ts", true, "u61"],
        ["foo_bar", true, "u61"],
      ]);
    });

    it("extracts all five quote forms as entities and suppresses inner re-extraction", () => {
      const query =
        'check `  NebulaCore  ` and 「奇点引擎」 and 《玄武协议》 and 『霜降模块』 and "Alpha-One" and `the`';
      const terms = extractPrecheckTerms(query);
      expect(
        terms.map((t) => [t.term, t.isEntity, t.mode, t.start, t.end]),
      ).toEqual([
        // Note existing offset quirk: start is matchStart + 1 (not shifted for inner leading spaces).
        ["NebulaCore", true, "u61", 7, 17],
        ["奇点引擎", true, "tri", 28, 32],
        ["玄武协议", true, "tri", 39, 43],
        ["霜降模块", true, "tri", 50, 54],
        ["Alpha-One", true, "u61", 61, 70],
      ]);
    });

    it("rejects slash commands, short strings, and pure emoji while tokenizing prose CLI commands", () => {
      expect(extractPrecheckTerms("")).toEqual([]);
      expect(extractPrecheckTerms("a")).toEqual([]);
      expect(extractPrecheckTerms("   /compact ZephyrEngine")).toEqual([]);
      expect(extractPrecheckTerms("🚀")).toEqual([]);
      expect(extractPrecheckTerms("🎉🔥✨")).toEqual([]);

      const cliQuery =
        "pnpm exec vitest run apps/host/test/memory-log-plugin.test.ts --reporter=verbose";
      const cliTerms = extractPrecheckTerms(cliQuery);
      expect(cliTerms.map((t) => [t.term, t.isEntity])).toEqual([
        ["pnpm", false],
        ["exec", false],
        ["vitest", false],
        ["apps/host/test/memory-log-plugin.test.ts", true],
        ["reporter", false],
        ["verbose", false],
      ]);
    });

    it("caps extracted candidate terms at MAX_CANDIDATE_TERMS (16) in pass order", () => {
      const tokens = Array.from({ length: 24 }, (_, i) => `EntityTok_${i}`);
      const terms = extractPrecheckTerms(tokens.join(" "));
      expect(terms).toHaveLength(MAX_CANDIDATE_TERMS);
      expect(terms[0]?.term).toBe("EntityTok_0");
      expect(terms[15]?.term).toBe("EntityTok_15");
    });

    it("detects Chinese and English recall cues accurately", () => {
      expect(hasRecallCue("")).toBe(false);
      expect(hasRecallCue("   ")).toBe(false);
      expect(hasRecallCue("上次聊的苍穹网关")).toBe(true);
      expect(hasRecallCue("排查过这个问题吗")).toBe(true);
      expect(hasRecallCue("What did we decide about LayerFS?")).toBe(true);
      expect(hasRecallCue("last   time we talked about it")).toBe(true);
      expect(hasRecallCue("hi\u017Ftory")).toBe(true);
      expect(hasRecallCue("bac\u212A when we shipped")).toBe(true);
      expect(hasRecallCue("Deploy staging cluster")).toBe(false);
    });

    it("handles exotic Unicode quotes, U+0130 case folding, astral code-point bounds, and non-letter CJK", () => {
      const terms = extractPrecheckTerms(
        "`Café` `café` `İstanbul` `i\u0307stanbul` `🚀x` `🚀` `---` ・・",
      );
      expect(terms.map((t) => [t.term, t.normalized, t.isEntity])).toEqual([
        ["Café", "café", true],
        ["İstanbul", "i\u0307stanbul", true],
        ["🚀x", "🚀x", true],
      ]);
      // Empty needle terminates cleanly without hanging.
      expect(identifierIndex("abc", "")).toBe(-1);
      expect(identifierIndex("   ", "")).toBe(0);
    });
  });

  describe("overlap deduplication & independent hit counting", () => {
    it("prevents overlapping CJK sub-terms from double-counting confidence", () => {
      // 5-char CJK chunk produces 4 pairwise-overlapping sub-terms: [0,4), [1,5), [0,3), [2,5).
      const extracted = extractPrecheckTerms("玄武限制器");
      expect(extracted).toHaveLength(1);
      const subTerms = extracted[0]?.subTerms ?? [];
      expect(subTerms.map((s) => [s.term, s.start, s.end])).toEqual([
        ["玄武限制", 0, 4],
        ["武限制器", 1, 5],
        ["玄武限", 0, 3],
        ["限制器", 2, 5],
      ]);

      // All 4 overlapping sub-terms hitting the same event with df=3 still count as 1 independent hit!
      const overlappingHits: PrecheckTermHit[] = subTerms.map((term) => ({
        term,
        df: 3,
      }));
      expect(countIndependentHits(overlappingHits)).toBe(1);

      const candidate: PrecheckCandidateInput = {
        event: makeEvent({ id: 1, content: "玄武限制器配置说明" }),
        hits: overlappingHits,
      };
      // Without recall cue, must NOT pass the >= 2 independent hits gate.
      expect(
        rankPrecheckCandidates([candidate], {
          extracted,
          globalLeader: false,
          recallCueDetected: false,
          maxClues: 3,
        }),
      ).toEqual([]);
      // With recall cue, 1 independent hit DOES pass.
      const withCue = rankPrecheckCandidates([candidate], {
        extracted,
        globalLeader: false,
        recallCueDetected: true,
        maxClues: 3,
      });
      expect(withCue).toHaveLength(1);
    });

    it("counts adjacent half-open spans [0,3) and [3,6) as 2 independent hits and picks optimal non-overlapping subset", () => {
      const extracted6 = extractPrecheckTerms("苍穹网玄武队");
      const subs6 = extracted6[0]?.subTerms ?? [];
      const left = subs6.find((s) => s.term === "苍穹网"); // [0, 3)
      const right = subs6.find((s) => s.term === "玄武队"); // [3, 6)
      assert.isDefined(left);
      assert.isDefined(right);
      expect(
        countIndependentHits([
          { term: left, df: 3 },
          { term: right, df: 3 },
        ]),
      ).toBe(2);

      // Long overlapping span [0, 10) vs two disjoint inner spans [1, 4) and [5, 9) -> optimal count is 2.
      expect(
        countIndependentHits([
          { term: makeTerm("abcdefghij", 0, 10), df: 1 },
          { term: makeTerm("bcd", 1, 4), df: 3 },
          { term: makeTerm("fghi", 5, 9), df: 3 },
        ]),
      ).toBe(2);

      // Duplicate normalized terms with different df collapse to 1 hit.
      expect(
        countIndependentHits([
          { term: makeTerm("Zephyr", 0, 6), df: 4 },
          { term: makeTerm("zephyr", 10, 16), df: 2 },
        ]),
      ).toBe(1);
    });
  });

  describe("ranking, tie-breaking, mandatory identifier confirmation, and snippet/budget formatting", () => {
    it("applies exact scoring formula and deterministic score/ts/id tie-breaking", () => {
      const termA = makeTerm("AlphaNode", 0, 9, { isEntity: true });
      const termB = makeTerm("BetaNode", 10, 18, { isEntity: true });
      const baseTs = Date.UTC(2026, 11, 20, 12, 0, 0);

      // Event 1: ultra-rare entity (df=1), user_msg -> 10 + (6-1)*4 + 12 + 2 = 44
      const e1 = makeEvent({
        id: 1,
        ts: baseTs,
        kind: "user_msg",
        content: "AlphaNode note",
      });
      // Event 2: same score as Event 1 (df=1, assistant_msg -> 44), newer ts -> ranks before Event 1
      const e2 = makeEvent({
        id: 2,
        ts: baseTs + 5000,
        kind: "assistant_msg",
        content: "AlphaNode newer",
      });
      // Event 3: same score (44) & same ts as Event 2, higher id -> ranks before Event 2
      const e3 = makeEvent({
        id: 9,
        ts: baseTs + 5000,
        kind: "assistant_msg",
        content: "AlphaNode higher id",
      });
      // Event 4: task_activity (+1) with 2 hits (df=2, df=3) -> 20 + 4*4 + 3*4 + 12 + 1 = 61 -> ranks #1
      const e4 = makeEvent({
        id: 4,
        ts: baseTs - 1000,
        kind: "task_activity",
        content: "AlphaNode and BetaNode",
      });
      // Event 5: tool_result (+0) with non-ultra-rare single entity (df=3) -> rejected without recall cue
      const e5 = makeEvent({
        id: 5,
        ts: baseTs + 9000,
        kind: "tool_result",
        content: "BetaNode tool output",
      });

      const ranked = rankPrecheckCandidates(
        [
          { event: e1, hits: [{ term: termA, df: 1 }] },
          { event: e2, hits: [{ term: termA, df: 1 }] },
          { event: e3, hits: [{ term: termA, df: 1 }] },
          {
            event: e4,
            hits: [
              { term: termA, df: 2 },
              { term: termB, df: 3 },
            ],
          },
          { event: e5, hits: [{ term: termB, df: 3 }] },
        ],
        {
          extracted: [termA, termB],
          globalLeader: false,
          recallCueDetected: false,
          maxClues: 3,
        },
      );

      expect(ranked.map((r) => [r.event.id, r.score])).toEqual([
        [4, 61],
        [9, 44],
        [2, 44],
      ]);
      expect(ranked[0]?.matchedTerms).toEqual(["AlphaNode", "BetaNode"]);
    });

    it("enforces Global Leader mandatory identifier boundary rules without breaking project chat", () => {
      const query = "以前 operation bot p1.cn #450 12:30";
      const extracted = extractPrecheckTerms(query, true);
      expect(
        extractMandatoryIdentifiers(extracted, true).map((t) => t.normalized),
      ).toEqual(["p1.cn", "#450"]);
      expect(extractMandatoryIdentifiers(extracted, false)).toEqual([]);

      // Boundary checks via identifierIndex
      expect(identifierIndex("修复p1.cn的问题", "p1.cn")).toBe(2);
      expect(identifierIndex("operation bot p1.cn2", "p1.cn")).toBe(-1);
      expect(identifierIndex("operation bot old-p1.cn", "p1.cn")).toBe(-1);
      expect(identifierIndex("operation bot p1.cn.example.org", "p1.cn")).toBe(
        -1,
      );
      expect(identifierIndex("repo#450 merged", "#450")).toBe(4);
      expect(identifierIndex("review #4500", "#450")).toBe(-1);

      // Candidate retrieved only by a rare non-identifier term is confirmed if content has the identifier.
      const opTerm = extracted.find((t) => t.normalized === "operation");
      assert.isDefined(opTerm);
      const badRow = makeEvent({
        id: 10,
        content: "operation bot old-p1.cn and #4500",
      });
      const goodRow = makeEvent({
        id: 11,
        content: "operation bot fixed p1.cn yesterday",
      });

      const leaderRanked = rankPrecheckCandidates(
        [
          { event: badRow, hits: [{ term: opTerm, df: 2 }] },
          { event: goodRow, hits: [{ term: opTerm, df: 2 }] },
        ],
        {
          extracted,
          globalLeader: true,
          recallCueDetected: true,
          maxClues: 3,
        },
      );
      expect(leaderRanked.map((r) => [r.event.id, r.focus])).toEqual([
        [11, "p1.cn"],
      ]);

      // Project chat (globalLeader=false) does NOT require mandatory identifiers.
      const projectRanked = rankPrecheckCandidates(
        [
          { event: badRow, hits: [{ term: opTerm, df: 2 }] },
          { event: goodRow, hits: [{ term: opTerm, df: 2 }] },
        ],
        {
          extracted,
          globalLeader: false,
          recallCueDetected: true,
          maxClues: 3,
        },
      );
      expect(projectRanked).toHaveLength(2);
    });

    it("centers snippets on focus, reports truncation accurately, and obeys strict token budgets", () => {
      const longText = `${"前置说明文字".repeat(45)} target p1.cn ${"后续排查细节".repeat(45)}`;
      const snipped = buildPrecheckSnippet(
        longText,
        longText.length,
        false,
        ["target"],
        120,
        "p1.cn",
      );
      expect(snipped.truncated).toBe(true);
      expect(snipped.snippet.startsWith("…")).toBe(true);
      expect(snipped.snippet.endsWith("…")).toBe(true);
      expect(snipped.snippet).toContain("p1.cn");

      // Short untruncated content vs archived blob (hasFullText=true)
      const shortClean = buildPrecheckSnippet(
        "Short   line\n\u3000\u00A0with   spaces\uFEFF",
        29,
        false,
        ["Short"],
        180,
      );
      expect(shortClean).toEqual({
        snippet: "Short line with spaces",
        truncated: false,
      });

      const blobShort = buildPrecheckSnippet(
        "Head preview text",
        24_000,
        true,
        ["Head"],
        180,
      );
      expect(blobShort).toEqual({
        snippet: "Head preview text…",
        truncated: true,
      });

      // Materialize + format 3 mixed clues within the default 400-token budget
      const clues: PrecheckClue[] = [1, 2, 3].map((id) =>
        materializePrecheckClue(
          {
            event: makeEvent({
              id,
              seq: id,
              ts: id === 3 ? Number.NaN : Date.UTC(2026, 11, 20, 14, 30, 0),
              content: `Clue ${id} ${"detail log ".repeat(22)} ObsidianShard_${id}`,
              hasFullText: id === 2,
            }),
            matchedTerms: [`ObsidianShard_${id}`],
            score: 50 - id,
          },
          id === 2 ? 22_000 : 270,
        ),
      );

      const defaultFormatted = formatPrecheckClues(
        clues,
        PRECHECK_DEFAULT_MAX_TOKENS,
      );
      expect(defaultFormatted.clues).toHaveLength(3);
      expect(defaultFormatted.estimatedTokens).toBeLessThanOrEqual(
        PRECHECK_DEFAULT_MAX_TOKENS,
      );
      expect(defaultFormatted.text).toContain("（原文 22000 字）");
      expect(defaultFormatted.text).toContain("1970-01-01 00:00Z");

      // Dense CJK clues (~216 tokens each at 180 CJK chars) shrink/cap strictly within 400 tokens
      const denseCjkClues: PrecheckClue[] = [1, 2, 3].map((id) =>
        materializePrecheckClue(
          {
            event: makeEvent({
              id: 100 + id,
              seq: id,
              content: `批次${id} ${"详细排查内容".repeat(40)} ObsidianShard_${id}`,
            }),
            matchedTerms: [`ObsidianShard_${id}`],
            score: 50 - id,
          },
          260,
        ),
      );
      const denseFormatted = formatPrecheckClues(
        denseCjkClues,
        PRECHECK_DEFAULT_MAX_TOKENS,
      );
      expect(denseFormatted.clues.length).toBeGreaterThanOrEqual(1);
      expect(denseFormatted.clues.length).toBeLessThan(3);
      expect(denseFormatted.estimatedTokens).toBeLessThanOrEqual(
        PRECHECK_DEFAULT_MAX_TOKENS,
      );

      // Tight budget shrinks snippets or stops before exceeding maxTokens
      const tight = formatPrecheckClues(clues, 110);
      expect(tight.clues.length).toBeGreaterThanOrEqual(1);
      expect(tight.estimatedTokens).toBeLessThanOrEqual(110);
      expect(memoryEstimateTokens(tight.text)).toBeLessThanOrEqual(110);

      // Budget too small for header or zero returns empty
      expect(formatPrecheckClues(clues, 0)).toEqual({
        text: "",
        clues: [],
        estimatedTokens: 0,
      });
      expect(formatPrecheckClues(clues, 10)).toEqual({
        text: "",
        clues: [],
        estimatedTokens: 0,
      });

      // Focus longer than shrinking targetChars causes clue to be dropped rather than splitting focus
      const longFocusClue = materializePrecheckClue(
        {
          event: makeEvent({
            id: 99,
            content: `${"x".repeat(90)} very.long.mandatory.identifier.example.com ${"y".repeat(90)}`,
          }),
          matchedTerms: ["very.long.mandatory.identifier.example.com"],
          score: 40,
          focus: "very.long.mandatory.identifier.example.com",
        },
        224,
      );
      const impossibleFocus = formatPrecheckClues([longFocusClue], 55);
      expect(impossibleFocus.clues).toEqual([]);
      expect(impossibleFocus.text).toBe("");
      expect(PRECHECK_MAX_TERM_DF).toBe(5);
    });
  });
});
