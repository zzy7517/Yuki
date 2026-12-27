/*
 * AST-level parity check between `@yuki/client-contracts` (`STATE_TARGET_SECTIONS`,
 * `DYNAMIC_STATE_TARGET_SECTIONS`, `OPERATION_ACTIONS`) and the host's registrations in
 * the host and shared machine library (`publish(...)`, `wire.stateOf(...)`, and `op(...)`).
 *
 * Uses the TypeScript compiler AST rather than a string regex so single-quoted literals,
 * template literals (`tasks.${id}`, `sessions.${sessionId}.nativeChild.${newId()}`), and
 * factory-returned section objects are all verified structurally.
 */
import { expectPresent } from "../../../test/expect-present";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  DYNAMIC_STATE_TARGET_SECTIONS,
  isKnownStateTarget,
  OPERATION_ACTIONS,
  sectionsOfStateTarget,
  STATE_TARGET_SECTIONS,
  stateTargets,
  type ArrayStateSectionNameOf,
  type BoardTaskDetail,
  type BoardTaskView,
  type BrowserHostCommandStatusView,
  type BrowserTabState,
  type ConversationInfo,
  type DefaultListStateTarget,
  type DynamicStateSectionPayloads,
  type DynamicStateTargetPattern,
  type InboxItemView,
  type NativeChildDetailMeta,
  type NativeChildStep,
  type RecentPlace,
  type RelayStatusView,
  type ScheduleView,
  type SessionLiveFactsView,
  type StateListItemOf,
  type StateSectionNameOf,
  type StateSectionPayloadOf,
  type StaticStateSectionPayloads,
  type StaticStateTarget,
  type WorkspaceBrowserStatusView,
  type WorkspaceCleanupSettings,
  type WorkspaceTerminalStatusView,
} from "../src/index";
import { hostRegistrationSources } from "./host-registration-sources";

/** Normalize a string literal, template literal, or local identifier constant to a target pattern. */
function resolveTargetPattern(
  expr: ts.Expression,
  locals: ReadonlyMap<string, ts.Expression>,
): string | undefined {
  if (ts.isStringLiteralLike(expr)) {
    return expr.text;
  }
  if (ts.isTemplateExpression(expr)) {
    let pattern = expr.head.text;
    for (const span of expr.templateSpans) {
      pattern += `*${span.literal.text}`;
    }
    return pattern;
  }
  if (ts.isIdentifier(expr)) {
    const init = locals.get(expr.text);
    if (init) {
      return resolveTargetPattern(init, locals);
    }
  }
  if (
    ts.isCallExpression(expr) &&
    ts.isIdentifier(expr.expression) &&
    locals.has(expr.expression.text)
  ) {
    const fn = expectPresent(locals.get(expr.expression.text));
    if (ts.isArrowFunction(fn) && !ts.isBlock(fn.body)) {
      return resolveTargetPattern(fn.body, locals);
    }
  }
  return undefined;
}

function extractObjectKeys(node: ts.ObjectLiteralExpression): string[] {
  const keys: string[] = [];
  for (const prop of node.properties) {
    if (
      (ts.isPropertyAssignment(prop) ||
        ts.isShorthandPropertyAssignment(prop) ||
        ts.isMethodDeclaration(prop)) &&
      (ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name))
    ) {
      keys.push(prop.name.text);
    } else if (ts.isSpreadAssignment(prop)) {
      // Handle conditional spreads such as `...(chatId ? {} : { timeline: ... })`.
      const inner = prop.expression;
      const unwrapped = ts.isParenthesizedExpression(inner)
        ? inner.expression
        : inner;
      if (ts.isConditionalExpression(unwrapped)) {
        if (ts.isObjectLiteralExpression(unwrapped.whenTrue)) {
          keys.push(...extractObjectKeys(unwrapped.whenTrue));
        }
        if (ts.isObjectLiteralExpression(unwrapped.whenFalse)) {
          keys.push(...extractObjectKeys(unwrapped.whenFalse));
        }
      } else if (ts.isObjectLiteralExpression(unwrapped)) {
        keys.push(...extractObjectKeys(unwrapped));
      }
    }
  }
  return keys;
}

function extractSectionsFromArg(arg: ts.Expression): string[] {
  if (ts.isObjectLiteralExpression(arg)) {
    return extractObjectKeys(arg);
  }
  if (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) {
    if (ts.isObjectLiteralExpression(arg.body)) {
      return extractObjectKeys(arg.body);
    }
    if (ts.isParenthesizedExpression(arg.body)) {
      if (ts.isObjectLiteralExpression(arg.body.expression)) {
        return extractObjectKeys(arg.body.expression);
      }
    }
    if (ts.isBlock(arg.body)) {
      const keys: string[] = [];
      const walk = (n: ts.Node): void => {
        if (
          ts.isReturnStatement(n) &&
          n.expression &&
          ts.isObjectLiteralExpression(n.expression)
        ) {
          keys.push(...extractObjectKeys(n.expression));
        }
        ts.forEachChild(n, walk);
      };
      walk(arg.body);
      return [...new Set(keys)];
    }
  }
  return [];
}

function extractStateOfSections(configArg: ts.Expression): string[] {
  if (!ts.isObjectLiteralExpression(configArg)) {
    return [];
  }
  const keys: string[] = [];
  for (const prop of configArg.properties) {
    if (
      ts.isPropertyAssignment(prop) &&
      ts.isIdentifier(prop.name) &&
      prop.name.text === "project"
    ) {
      const walk = (n: ts.Node): void => {
        if (
          ts.isPropertyAssignment(n) &&
          ts.isIdentifier(n.name) &&
          n.name.text === "sections" &&
          ts.isObjectLiteralExpression(n.initializer)
        ) {
          keys.push(...extractObjectKeys(n.initializer));
        }
        ts.forEachChild(n, walk);
      };
      walk(prop.initializer);
    }
  }
  return [...new Set(keys)];
}

interface FoundStateRegistration {
  file: string;
  target: string;
  sections: string[];
}

function scanHostAst(): {
  states: FoundStateRegistration[];
  ops: string[];
} {
  const states: FoundStateRegistration[] = [];
  const ops: string[] = [];

  for (const { file, text } of hostRegistrationSources()) {
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);

    const locals = new Map<string, ts.Expression>();
    const collectLocals = (node: ts.Node): void => {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer
      ) {
        locals.set(node.name.text, node.initializer);
      }
      ts.forEachChild(node, collectLocals);
    };
    collectLocals(sf);

    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        // `publish(wire, target, sections, ...)`
        if (
          ts.isIdentifier(node.expression) &&
          node.expression.text === "publish" &&
          node.arguments.length >= 3
        ) {
          const target = resolveTargetPattern(
            expectPresent(node.arguments[1]),
            locals,
          );
          const sections = extractSectionsFromArg(
            expectPresent(node.arguments[2]),
          );
          states.push({
            file,
            target: target ?? "<unresolved>",
            sections,
          });
        }
        // Direct `.stateOf(target, { project: ... })` (excluding `Graph.stateOf(edge)`)
        if (
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === "stateOf" &&
          node.arguments.length >= 2 &&
          ts.isObjectLiteralExpression(expectPresent(node.arguments[1]))
        ) {
          const target = resolveTargetPattern(
            expectPresent(node.arguments[0]),
            locals,
          );
          const sections = extractStateOfSections(
            expectPresent(node.arguments[1]),
          );
          states.push({
            file,
            target: target ?? "<unresolved>",
            sections,
          });
        }
        // `op(wire, target, action, ...)`
        if (
          ts.isIdentifier(node.expression) &&
          node.expression.text === "op" &&
          node.arguments.length >= 3
        ) {
          const target = resolveTargetPattern(
            expectPresent(node.arguments[1]),
            locals,
          );
          const action = resolveTargetPattern(
            expectPresent(node.arguments[2]),
            locals,
          );
          if (
            target !== undefined &&
            target !== "" &&
            action !== undefined &&
            action !== ""
          ) {
            ops.push(`${target}.${action}`);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  return { states, ops };
}

describe("the wire state push catalog (STATE_TARGET_SECTIONS)", () => {
  const { states, ops } = scanHostAst();
  const catalogMap = new Map<string, readonly string[]>([
    ...Object.entries(STATE_TARGET_SECTIONS),
    ...Object.entries(DYNAMIC_STATE_TARGET_SECTIONS),
  ]);

  it("resolves every publish() and wire.stateOf() registration via TypeScript AST", () => {
    expect(states.length).toBeGreaterThan(20);
    const unresolved = states.filter((s) => s.target === "<unresolved>");
    expect(unresolved).toEqual([]);
  });

  it("catalogues every target and exact section set published by the host", () => {
    for (const reg of states) {
      const declared = catalogMap.get(reg.target);
      expect(
        declared,
        `unlisted state target "${reg.target}" in ${reg.file}`,
      ).toBeDefined();
      expect(
        [...reg.sections].sort(),
        `section mismatch for "${reg.target}" in ${reg.file}`,
      ).toEqual([...(declared ?? [])].sort());
    }
  });

  it("has no stale targets in the catalog that the host no longer publishes", () => {
    const publishedTargets = new Set(states.map((s) => s.target));
    const stale = [...catalogMap.keys()].filter(
      (key) => !publishedTargets.has(key),
    );
    expect(
      stale,
      "declared in STATE_TARGET_SECTIONS but not published",
    ).toEqual([]);
  });

  it("also verifies op() registrations via AST parity with OPERATION_ACTIONS", () => {
    const declaredOps = Object.entries(OPERATION_ACTIONS).flatMap(
      ([target, actions]) => actions.map((action) => `${target}.${action}`),
    );
    expect([...ops].sort()).toEqual([...declaredOps].sort());
  });

  it("validates concrete static and dynamic targets at runtime via helpers", () => {
    expect(isKnownStateTarget("projects")).toBe(true);
    expect(sectionsOfStateTarget("projects")).toEqual([
      "singleLeader",
      "list",
      "deleted",
    ]);
    expect(isKnownStateTarget(stateTargets.conversation("conv_1"))).toBe(true);
    expect(isKnownStateTarget(stateTargets.task("task_1"))).toBe(true);
    expect(isKnownStateTarget(stateTargets.session("sess_1"))).toBe(true);
    expect(
      sectionsOfStateTarget(stateTargets.nativeChild("sess_1", "stream_9")),
    ).toEqual(["meta", "committed", "tail"]);
    expect(
      sectionsOfStateTarget(stateTargets.workspaceTerminal("term_1")),
    ).toEqual(["status"]);
    expect(
      sectionsOfStateTarget(stateTargets.workspaceBrowser("tab_1")),
    ).toEqual(["state", "status"]);
    expect(
      sectionsOfStateTarget(stateTargets.browserHostCommands("client_1")),
    ).toEqual(["status"]);
    expect(isKnownStateTarget("nonexistentTarget")).toBe(false);
  });

  it("maps every static and dynamic (target, section) pair to exact payload types (缝隙15)", () => {
    type IsExact<A, B> =
      (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
        ? true
        : false;
    type Assert<T extends true> = T;

    const _staticKeysCoverAll: Assert<
      IsExact<keyof StaticStateSectionPayloads, StaticStateTarget>
    > = true;
    const _dynamicKeysCoverAll: Assert<
      IsExact<keyof DynamicStateSectionPayloads, DynamicStateTargetPattern>
    > = true;
    const _schedulesList: Assert<
      IsExact<StateSectionPayloadOf<"schedules", "list">, ScheduleView[]>
    > = true;
    const _relayStatus: Assert<
      IsExact<StateSectionPayloadOf<"relay", "status">, RelayStatusView>
    > = true;
    const _workspacesSettings: Assert<
      IsExact<
        StateSectionPayloadOf<"workspaces", "settings">,
        WorkspaceCleanupSettings
      >
    > = true;
    const _convInfo: Assert<
      IsExact<
        StateSectionPayloadOf<`conversations.${string}`, "info">,
        ConversationInfo | null
      >
    > = true;
    const _taskDetail: Assert<
      IsExact<StateSectionPayloadOf<`tasks.${string}`, "task">, BoardTaskDetail>
    > = true;
    const _sessionFacts: Assert<
      IsExact<
        StateSectionPayloadOf<`sessions.${string}`, "liveFacts">,
        SessionLiveFactsView | null
      >
    > = true;
    const _nativeChildMeta: Assert<
      IsExact<
        StateSectionPayloadOf<
          `sessions.${string}.nativeChild.${string}`,
          "meta"
        >,
        NativeChildDetailMeta
      >
    > = true;
    const _nativeChildTail: Assert<
      IsExact<
        StateSectionPayloadOf<
          `sessions.${string}.nativeChild.${string}`,
          "tail"
        >,
        NativeChildStep[]
      >
    > = true;
    const _terminalStatus: Assert<
      IsExact<
        StateSectionPayloadOf<`taskWorkspace.terminals.${string}`, "status">,
        WorkspaceTerminalStatusView
      >
    > = true;
    const _browserState: Assert<
      IsExact<
        StateSectionPayloadOf<`taskWorkspace.browsers.${string}`, "state">,
        BrowserTabState
      >
    > = true;
    const _browserStatus: Assert<
      IsExact<
        StateSectionPayloadOf<`taskWorkspace.browsers.${string}`, "status">,
        WorkspaceBrowserStatusView
      >
    > = true;
    const _browserHostStatus: Assert<
      IsExact<
        StateSectionPayloadOf<`browserHost.commands.${string}`, "status">,
        BrowserHostCommandStatusView
      >
    > = true;
    const _tasksArrays: Assert<
      IsExact<ArrayStateSectionNameOf<"tasks">, "list" | "archived">
    > = true;
    const _archivedTaskItem: Assert<
      IsExact<StateListItemOf<"tasks", "archived">, BoardTaskView>
    > = true;
    const _inboxItem: Assert<
      IsExact<StateListItemOf<"inbox", "items">, InboxItemView>
    > = true;
    const _recentPlaceItem: Assert<
      IsExact<StateListItemOf<"places", "recent">, RecentPlace>
    > = true;
    const _placesNotDefaultList: Assert<
      "places" extends DefaultListStateTarget ? false : true
    > = true;
    const _schedulesIsDefaultList: Assert<
      "schedules" extends DefaultListStateTarget ? true : false
    > = true;

    // Every section declared in STATE_TARGET_SECTIONS is a valid StateSectionNameOf<T>.
    const totalSections = (
      Object.keys(STATE_TARGET_SECTIONS) as StaticStateTarget[]
    ).reduce((sum, key) => {
      const names: readonly StateSectionNameOf<typeof key>[] =
        STATE_TARGET_SECTIONS[key];
      return sum + names.length;
    }, 0);

    expect(totalSections).toBeGreaterThan(35);
    expect([
      _staticKeysCoverAll,
      _dynamicKeysCoverAll,
      _schedulesList,
      _relayStatus,
      _workspacesSettings,
      _convInfo,
      _taskDetail,
      _sessionFacts,
      _nativeChildMeta,
      _nativeChildTail,
      _terminalStatus,
      _browserState,
      _browserStatus,
      _browserHostStatus,
      _tasksArrays,
      _archivedTaskItem,
      _inboxItem,
      _recentPlaceItem,
      _placesNotDefaultList,
      _schedulesIsDefaultList,
    ]).not.toContain(false);
  });
});
