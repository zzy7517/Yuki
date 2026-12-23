import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import type {
  CacheReportMetrics,
  ConversationMemberUsage,
  ConversationUsage,
  ConversationUsageTotals,
  CustomModelPrice,
  RuntimeTokenCounts,
  TaskTokenTotals,
  TokenBreakdown,
  TokenBreakdownWithRetention,
  Usage,
  UsageHourBucket,
  UsageTotals,
} from "../src/index";

type IsExact<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
type AssertTrue<T extends true> = T;

describe("shared token and usage counter contracts (重复57)", () => {
  it("composes all 6 usage shapes from TokenBreakdown without altering wire fields or nullability", () => {
    const base: TokenBreakdown = {
      input: 120,
      output: 40,
      cacheRead: 800,
      cacheWrite: 60,
    };

    const messageUsage: Usage = {
      ...base,
      cacheWrite1h: 20,
      reasoning: 10,
      totalTokens: 1020,
      cost: { ...base, total: 0.015 },
    };

    const runtimeCounts: RuntimeTokenCounts = {
      ...base,
      reasoning: 12,
    };

    const rolling: UsageTotals = {
      ...base,
      requests: 3,
      failed: 0,
      reasoning: 10,
      total: 1020,
      cost: 0.015,
    };

    const hourly: UsageHourBucket = {
      hour: 1_765_000_000_000,
      agentId: "agent-1",
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      ...base,
      cacheWrite1h: 20,
      requests: 3,
      failed: 0,
      reasoning: 10,
      total: 1020,
      cost: 0.015,
      providerCost: 0.015,
      unpriced: 0,
      unpricedTokens: 0,
      cacheReportedRequests: 3,
      cacheReportedPrompt: 980,
      cacheReportedRead: 800,
      cacheSavings: 0.004,
    };

    const member: ConversationMemberUsage = {
      agentId: "agent-1",
      ...base,
      requests: 2,
      reasoning: null,
      total: 1020,
      cost: null,
      unpriced: 2,
    };

    const conversation: ConversationUsage = {
      conversationId: "conv-1",
      ...base,
      requests: 2,
      reasoning: null,
      total: 1020,
      cost: null,
      unpriced: 2,
      members: [member],
    };

    const taskTokens: TaskTokenTotals = {
      ...base,
      reasoning: null,
      total: 1020,
      cost: null,
    };

    const customPrice: CustomModelPrice = {
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      ...base,
      cacheWrite1h: 6,
      updatedAt: 1_765_000_000_000,
    };

    // Every token-carrying shape satisfies TokenBreakdown; aggregates satisfy CacheReportMetrics.
    const breakdowns: TokenBreakdown[] = [
      messageUsage,
      messageUsage.cost,
      runtimeCounts,
      rolling,
      hourly,
      member,
      conversation,
      taskTokens,
      customPrice,
    ];
    const cacheMetrics: CacheReportMetrics[] = [
      rolling,
      hourly,
      member,
      conversation,
      taskTokens,
    ];
    const retention: TokenBreakdownWithRetention[] = [
      messageUsage,
      rolling,
      hourly,
      member,
      conversation,
      taskTokens,
      customPrice,
    ];
    const scoped: ConversationUsageTotals[] = [member, conversation];

    const _exactHour: AssertTrue<
      IsExact<
        Omit<UsageHourBucket, "hour" | "agentId" | "provider" | "model">,
        Required<UsageTotals>
      >
    > = true;
    const _exactConv: AssertTrue<
      IsExact<
        Omit<ConversationUsage, "conversationId" | "members">,
        Omit<ConversationMemberUsage, "agentId">
      >
    > = true;

    expect(breakdowns).toHaveLength(9);
    expect(cacheMetrics).toHaveLength(5);
    expect(retention).toHaveLength(7);
    expect(scoped).toHaveLength(2);
    expect(_exactHour).toBe(true);
    expect(_exactConv).toBe(true);
  });

  it("declares the four base token fields once on TokenBreakdown instead of duplicating them", () => {
    const coreKeys = ["input", "output", "cacheRead", "cacheWrite"];
    const files = ["usage.ts", "data.ts", "tasks.ts", "link.ts"] as const;
    const declaringInterfaces: string[] = [];

    for (const name of files) {
      const fullPath = fileURLToPath(
        new URL(`../src/${name}`, import.meta.url),
      );
      const sf = ts.createSourceFile(
        fullPath,
        readFileSync(fullPath, "utf8"),
        ts.ScriptTarget.Latest,
        true,
      );
      const walk = (node: ts.Node): void => {
        if (ts.isInterfaceDeclaration(node)) {
          const ownProps = new Set(
            node.members
              .filter(ts.isPropertySignature)
              .map((m) =>
                ts.isIdentifier(m.name) || ts.isStringLiteralLike(m.name)
                  ? m.name.text
                  : "",
              ),
          );
          if (coreKeys.every((k) => ownProps.has(k))) {
            declaringInterfaces.push(`${name}:${node.name.text}`);
          }
        }
        ts.forEachChild(node, walk);
      };
      walk(sf);
    }

    expect(declaringInterfaces).toEqual(["usage.ts:TokenBreakdown"]);
  });
});
