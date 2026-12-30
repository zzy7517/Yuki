/**
 * Zero-duplication runtime schema validator backed directly by the TypeScript Compiler
 * `TypeChecker` over `@yuki/client-contracts` (`packages/client-contracts/src/index.ts`).
 *
 * Eliminates duplicate hand-maintained Zod/JSON schemas: any change to `OperationResults`,
 * `OperationArgs`, `StaticStateSectionPayloads`, or `DynamicStateSectionPayloads` immediately
 * takes effect at runtime for both unit tests and live Blood/Node Host wire payloads.
 */
import { resolve } from "node:path";
import ts from "typescript";
import {
  DYNAMIC_STATE_TARGET_SECTIONS,
  STATE_TARGET_SECTIONS,
  sectionsOfStateTarget,
  type DynamicStateTargetPattern,
} from "../src/index";

export interface SchemaValidationError {
  readonly path: string;
  readonly expected: string;
  readonly actual: string;
  readonly message: string;
}

export interface StateSnapshotValidationOptions {
  /**
   * When `true`, allows omitting sections declared optional on dynamic targets
   * (e.g., `tasks.<id>` omitting `timeline`, `activity`, or `runStarts` once a task chat exists).
   * Defaults to `false` (all catalogued sections must be present).
   */
  readonly allowPartialOptional?: boolean | undefined;
}

const OPTIONAL_DYNAMIC_SECTIONS: Readonly<Record<string, ReadonlySet<string>>> =
  {
    "tasks.*": new Set(["timeline", "activity", "runStarts"]),
  };

const DYNAMIC_PATTERN_MATCHERS: readonly {
  readonly regex: RegExp;
  readonly pattern: DynamicStateTargetPattern;
}[] = [
  { regex: /^artifacts\.[^.]+$/u, pattern: "artifacts.*" },
  {
    regex: /^sessions\.[^.]+\.nativeChild\.[^.]+$/u,
    pattern: "sessions.*.nativeChild.*",
  },
  { regex: /^sessions\.[^.]+$/u, pattern: "sessions.*" },
  { regex: /^conversations\.[^.]+$/u, pattern: "conversations.*" },
  { regex: /^tasks\.[^.]+$/u, pattern: "tasks.*" },
  {
    regex: /^taskWorkspace\.terminals\.[^.]+$/u,
    pattern: "taskWorkspace.terminals.*",
  },
  {
    regex: /^taskWorkspace\.browsers\.[^.]+$/u,
    pattern: "taskWorkspace.browsers.*",
  },
  {
    regex: /^browserHost\.commands\.[^.]+$/u,
    pattern: "browserHost.commands.*",
  },
];

/** Resolve a concrete runtime target string to its dynamic target pattern, if it is dynamic. */
export function stateTargetPattern(
  target: string,
): DynamicStateTargetPattern | undefined {
  if (Object.hasOwn(STATE_TARGET_SECTIONS, target)) {
    return undefined;
  }
  for (const matcher of DYNAMIC_PATTERN_MATCHERS) {
    if (matcher.regex.test(target)) {
      return matcher.pattern;
    }
  }
  return undefined;
}

interface ContractTypeContext {
  readonly checker: ts.TypeChecker;
  readonly exportsByName: ReadonlyMap<string, ts.Symbol>;
  readonly operationResults: ts.Type;
  readonly operationArgs: ts.Type;
  readonly staticStatePayloads: ts.Type;
  readonly dynamicStatePayloads: ts.Type;
  readonly typeIds: WeakMap<ts.Type, number>;
  nextTypeId: number;
}

let cachedContext: ContractTypeContext | undefined = undefined;

function atIndex<T>(items: readonly T[], index: number): T | undefined {
  return index >= 0 && index < items.length ? items[index] : undefined;
}

function loadExportedType(
  checker: ts.TypeChecker,
  exportsByName: ReadonlyMap<string, ts.Symbol>,
  name: string,
): ts.Type {
  const sym = exportsByName.get(name);
  if (sym === undefined) {
    throw new Error(
      `runtime-schema-validator: exported type "${name}" not found in @yuki/client-contracts`,
    );
  }
  const resolved =
    (sym.flags & ts.SymbolFlags.Alias) !== 0
      ? checker.getAliasedSymbol(sym)
      : sym;
  return checker.getDeclaredTypeOfSymbol(resolved);
}

function getContext(): ContractTypeContext {
  if (cachedContext !== undefined) {
    return cachedContext;
  }
  const pkgRoot = resolve(import.meta.dirname, "..");
  const tsconfigPath = resolve(pkgRoot, "tsconfig.json");
  const entryFile = resolve(pkgRoot, "src/index.ts");

  const configRead = ts.readConfigFile(tsconfigPath, (path) =>
    ts.sys.readFile(path),
  );
  if (configRead.error !== undefined) {
    throw new Error(
      `runtime-schema-validator: failed to read ${tsconfigPath}: ${ts.flattenDiagnosticMessageText(configRead.error.messageText, "\n")}`,
    );
  }
  const parsed = ts.parseJsonConfigFileContent(
    configRead.config,
    ts.sys,
    pkgRoot,
    { noEmit: true, skipLibCheck: true },
    tsconfigPath,
  );
  const program = ts.createProgram({
    rootNames: [entryFile],
    options: {
      ...parsed.options,
      noEmit: true,
      skipLibCheck: true,
    },
  });
  const checker = program.getTypeChecker();
  const sourceFile = program.getSourceFile(entryFile);
  if (sourceFile === undefined) {
    throw new Error(
      `runtime-schema-validator: failed to load source file ${entryFile}`,
    );
  }
  const moduleSymbol = checker.getSymbolAtLocation(sourceFile);
  if (moduleSymbol === undefined) {
    throw new Error(
      `runtime-schema-validator: module symbol not found for ${entryFile}`,
    );
  }
  const exportsByName = new Map<string, ts.Symbol>();
  for (const sym of checker.getExportsOfModule(moduleSymbol)) {
    exportsByName.set(sym.getName(), sym);
  }

  cachedContext = {
    checker,
    exportsByName,
    operationResults: loadExportedType(
      checker,
      exportsByName,
      "OperationResults",
    ),
    operationArgs: loadExportedType(checker, exportsByName, "OperationArgs"),
    staticStatePayloads: loadExportedType(
      checker,
      exportsByName,
      "StaticStateSectionPayloads",
    ),
    dynamicStatePayloads: loadExportedType(
      checker,
      exportsByName,
      "DynamicStateSectionPayloads",
    ),
    typeIds: new WeakMap<ts.Type, number>(),
    nextTypeId: 1,
  };
  return cachedContext;
}

function getTypeId(ctx: ContractTypeContext, type: ts.Type): number {
  const existing = ctx.typeIds.get(type);
  if (existing !== undefined) {
    return existing;
  }
  const assigned = ctx.nextTypeId;
  ctx.nextTypeId += 1;
  ctx.typeIds.set(type, assigned);
  return assigned;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTypeReference(type: ts.Type): type is ts.TypeReference {
  return (
    (type.flags & ts.TypeFlags.Object) !== 0 &&
    "objectFlags" in type &&
    typeof type.objectFlags === "number" &&
    (type.objectFlags & ts.ObjectFlags.Reference) !== 0
  );
}

function isTupleType(type: ts.Type): type is ts.TupleType {
  return (
    (type.flags & ts.TypeFlags.Object) !== 0 &&
    "objectFlags" in type &&
    typeof type.objectFlags === "number" &&
    (type.objectFlags & ts.ObjectFlags.Tuple) !== 0
  );
}

function isTemplateLiteralType(type: ts.Type): type is ts.TemplateLiteralType {
  return (type.flags & ts.TypeFlags.TemplateLiteral) !== 0;
}

function makeError(
  path: string,
  expected: string,
  actual: string,
  customMessage?: string,
): SchemaValidationError {
  return {
    path,
    expected,
    actual,
    message: customMessage ?? `${path}: expected ${expected}, got ${actual}`,
  };
}

function describeActual(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (value === undefined) {
    return "undefined";
  }
  if (Array.isArray(value)) {
    return "array";
  }
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : `number(${String(value)})`;
  }
  if (typeof value === "boolean") {
    return String(value);
  }
  if (typeof value === "bigint") {
    return `${String(value)}n`;
  }
  return typeof value;
}

function describeType(ctx: ContractTypeContext, type: ts.Type): string {
  if (type.isUnion()) {
    let hasTrue = false;
    let hasFalse = false;
    let hasNull = false;
    let hasUndefined = false;
    const parts: string[] = [];
    for (const member of type.types) {
      if ((member.flags & ts.TypeFlags.Null) !== 0) {
        hasNull = true;
        continue;
      }
      if ((member.flags & ts.TypeFlags.Undefined) !== 0) {
        hasUndefined = true;
        continue;
      }
      if ((member.flags & ts.TypeFlags.BooleanLiteral) !== 0) {
        const text = ctx.checker.typeToString(member);
        if (text === "true") {
          hasTrue = true;
          continue;
        }
        if (text === "false") {
          hasFalse = true;
          continue;
        }
      }
      parts.push(describeType(ctx, member));
    }
    if (hasTrue && hasFalse) {
      parts.unshift("boolean");
    } else if (hasTrue) {
      parts.unshift("true");
    } else if (hasFalse) {
      parts.unshift("false");
    }
    if (hasNull) {
      parts.push("null");
    }
    if (hasUndefined) {
      parts.push("undefined");
    }
    return [...new Set(parts)].join(" | ");
  }
  if ((type.flags & ts.TypeFlags.String) !== 0) {
    return "string";
  }
  if ((type.flags & ts.TypeFlags.Number) !== 0) {
    return "number";
  }
  if ((type.flags & ts.TypeFlags.Boolean) !== 0) {
    return "boolean";
  }
  if ((type.flags & ts.TypeFlags.Null) !== 0) {
    return "null";
  }
  if ((type.flags & ts.TypeFlags.Undefined) !== 0) {
    return "undefined";
  }
  if ((type.flags & ts.TypeFlags.Never) !== 0) {
    return "never";
  }
  return ctx.checker.typeToString(
    type,
    undefined,
    ts.TypeFormatFlags.NoTruncation,
  );
}

function allowsUndefined(type: ts.Type): boolean {
  if ((type.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Void)) !== 0) {
    return true;
  }
  if ((type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0) {
    return true;
  }
  if (type.isUnion()) {
    return type.types.some((member) => allowsUndefined(member));
  }
  return false;
}

function isSimpleIdentifier(key: string): boolean {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(key);
}

function joinFieldPath(parent: string, key: string): string {
  if (isSimpleIdentifier(key)) {
    return `${parent}.${key}`;
  }
  return `${parent}[${JSON.stringify(key)}]`;
}

function escapeRegExp(text: string): string {
  return text.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);
}

function templateSlotPattern(ctx: ContractTypeContext, type: ts.Type): string {
  if (type.isStringLiteral()) {
    return escapeRegExp(type.value);
  }
  if (type.isNumberLiteral()) {
    return escapeRegExp(String(type.value));
  }
  if ((type.flags & ts.TypeFlags.BooleanLiteral) !== 0) {
    return escapeRegExp(ctx.checker.typeToString(type));
  }
  if ((type.flags & ts.TypeFlags.Boolean) !== 0) {
    return "(?:true|false)";
  }
  if ((type.flags & ts.TypeFlags.Number) !== 0) {
    return String.raw`-?(?:\d+(?:\.\d+)?|\.\d+)`;
  }
  if (type.isUnion()) {
    return `(?:${type.types.map((m) => templateSlotPattern(ctx, m)).join("|")})`;
  }
  return String.raw`[\s\S]*`;
}

function matchesTemplateLiteral(
  ctx: ContractTypeContext,
  type: ts.TemplateLiteralType,
  value: string,
): boolean {
  let pattern = "^";
  for (let i = 0; i < type.texts.length; i += 1) {
    const literalPart = atIndex(type.texts, i) ?? "";
    pattern += escapeRegExp(literalPart);
    const slotType = atIndex(type.types, i);
    if (slotType !== undefined) {
      pattern += templateSlotPattern(ctx, slotType);
    }
  }
  pattern += "$";
  return new RegExp(pattern, "u").test(value);
}

function isObjectLikeType(ctx: ContractTypeContext, type: ts.Type): boolean {
  if (ctx.checker.isArrayType(type) || ctx.checker.isTupleType(type)) {
    return false;
  }
  if (type.isIntersection()) {
    return type.types.every((m) => isObjectLikeType(ctx, m));
  }
  return (type.flags & (ts.TypeFlags.Object | ts.TypeFlags.NonPrimitive)) !== 0;
}

function isLiteralOnlyType(type: ts.Type): boolean {
  if (
    type.isStringLiteral() ||
    type.isNumberLiteral() ||
    (type.flags & ts.TypeFlags.BooleanLiteral) !== 0 ||
    (type.flags & ts.TypeFlags.Null) !== 0
  ) {
    return true;
  }
  if (type.isUnion()) {
    return type.types.every((m) => isLiteralOnlyType(m));
  }
  return false;
}

function matchesLiteralType(
  ctx: ContractTypeContext,
  type: ts.Type,
  value: unknown,
): boolean {
  if (type.isStringLiteral()) {
    return value === type.value;
  }
  if (type.isNumberLiteral()) {
    return value === type.value;
  }
  if ((type.flags & ts.TypeFlags.BooleanLiteral) !== 0) {
    return value === (ctx.checker.typeToString(type) === "true");
  }
  if ((type.flags & ts.TypeFlags.Null) !== 0) {
    return value === null;
  }
  if (type.isUnion()) {
    return type.types.some((m) => matchesLiteralType(ctx, m, value));
  }
  return false;
}

function findDiscriminantMatch(
  ctx: ContractTypeContext,
  members: readonly ts.Type[],
  value: Record<string, unknown>,
  path: string,
  activeStack: Map<object, Set<number>>,
): SchemaValidationError[] | undefined {
  if (members.length < 2 || !members.every((m) => isObjectLikeType(ctx, m))) {
    return undefined;
  }
  const first = atIndex(members, 0);
  if (first === undefined) {
    return undefined;
  }
  const candidateProps = ctx.checker.getPropertiesOfType(first);
  for (const prop of candidateProps) {
    const key = prop.getName();
    const memberPropTypes: ts.Type[] = [];
    let allLiteral = true;
    for (const member of members) {
      const mProp = member.getProperty(key);
      if (
        mProp === undefined ||
        (mProp.flags & ts.SymbolFlags.Optional) !== 0
      ) {
        allLiteral = false;
        break;
      }
      const mType = ctx.checker.getTypeOfSymbol(mProp);
      if (!isLiteralOnlyType(mType)) {
        allLiteral = false;
        break;
      }
      memberPropTypes.push(mType);
    }
    if (!allLiteral || memberPropTypes.length !== members.length) {
      continue;
    }

    const actualDisc = Object.hasOwn(value, key) ? value[key] : undefined;
    const matchedMembers: ts.Type[] = [];
    for (let i = 0; i < members.length; i += 1) {
      const mType = atIndex(memberPropTypes, i);
      const member = atIndex(members, i);
      if (
        mType !== undefined &&
        member !== undefined &&
        matchesLiteralType(ctx, mType, actualDisc)
      ) {
        matchedMembers.push(member);
      }
    }
    if (matchedMembers.length === 1) {
      const sole = atIndex(matchedMembers, 0);
      if (sole !== undefined) {
        return validateAgainstType(ctx, value, sole, path, activeStack);
      }
    }
    if (matchedMembers.length === 0) {
      const expectedVals = [
        ...new Set(memberPropTypes.map((t) => describeType(ctx, t))),
      ].join(" | ");
      return [
        makeError(
          joinFieldPath(path, key),
          expectedVals,
          describeActual(actualDisc),
        ),
      ];
    }
  }
  return undefined;
}

function validateTuple(
  ctx: ContractTypeContext,
  value: unknown,
  type: ts.Type,
  path: string,
  activeStack: Map<object, Set<number>>,
): SchemaValidationError[] {
  if (!Array.isArray(value)) {
    return [makeError(path, describeType(ctx, type), describeActual(value))];
  }
  const items: readonly unknown[] = value;
  let tupleTarget: ts.TupleType | undefined = undefined;
  let elementTypes: readonly ts.Type[] = [];
  if (isTypeReference(type) && isTupleType(type.target)) {
    tupleTarget = type.target;
    elementTypes = ctx.checker.getTypeArguments(type);
  } else if (isTupleType(type)) {
    tupleTarget = type;
    elementTypes = ctx.checker.getTypeArguments(type);
  }
  if (tupleTarget === undefined) {
    return [];
  }

  const errors: SchemaValidationError[] = [];
  const flags = tupleTarget.elementFlags;
  const minLen = tupleTarget.minLength;
  const hasRest = (tupleTarget.combinedFlags & ts.ElementFlags.Variable) !== 0;
  if (items.length < minLen) {
    errors.push(
      makeError(
        path,
        `tuple of at least ${String(minLen)} elements (${describeType(ctx, type)})`,
        `array of length ${String(items.length)}`,
      ),
    );
    return errors;
  }
  if (!hasRest && items.length > elementTypes.length) {
    errors.push(
      makeError(
        path,
        `tuple of at most ${String(elementTypes.length)} elements (${describeType(ctx, type)})`,
        `array of length ${String(items.length)}`,
      ),
    );
    return errors;
  }

  for (let i = 0; i < items.length; i += 1) {
    const elemType = atIndex(elementTypes, i);
    const elemFlag = atIndex(flags, i) ?? ts.ElementFlags.Required;
    if (elemType === undefined) {
      break;
    }
    if ((elemFlag & ts.ElementFlags.Rest) !== 0) {
      for (let j = i; j < items.length; j += 1) {
        errors.push(
          ...validateAgainstType(
            ctx,
            atIndex(items, j),
            elemType,
            `${path}[${String(j)}]`,
            activeStack,
          ),
        );
      }
      break;
    }
    const item: unknown = atIndex(items, i);
    if (item === undefined && (elemFlag & ts.ElementFlags.Optional) !== 0) {
      continue;
    }
    errors.push(
      ...validateAgainstType(
        ctx,
        item,
        elemType,
        `${path}[${String(i)}]`,
        activeStack,
      ),
    );
  }
  return errors;
}

function validateArray(
  ctx: ContractTypeContext,
  value: unknown,
  type: ts.Type,
  path: string,
  activeStack: Map<object, Set<number>>,
): SchemaValidationError[] {
  if (!Array.isArray(value)) {
    return [makeError(path, describeType(ctx, type), describeActual(value))];
  }
  const items: readonly unknown[] = value;
  const elemType = ctx.checker.getIndexTypeOfType(type, ts.IndexKind.Number);
  if (elemType === undefined) {
    return [];
  }
  const errors: SchemaValidationError[] = [];
  for (let i = 0; i < items.length; i += 1) {
    errors.push(
      ...validateAgainstType(
        ctx,
        atIndex(items, i),
        elemType,
        `${path}[${String(i)}]`,
        activeStack,
      ),
    );
  }
  return errors;
}

function validateObject(
  ctx: ContractTypeContext,
  value: unknown,
  type: ts.Type,
  path: string,
  activeStack: Map<object, Set<number>>,
): SchemaValidationError[] {
  if (!isPlainObject(value)) {
    return [makeError(path, describeType(ctx, type), describeActual(value))];
  }
  const errors: SchemaValidationError[] = [];
  const props = ctx.checker.getPropertiesOfType(type);
  const namedKeys = new Set<string>();

  for (const prop of props) {
    const key = prop.getName();
    namedKeys.add(key);
    const isOptional = (prop.flags & ts.SymbolFlags.Optional) !== 0;
    const propType = ctx.checker.getTypeOfSymbol(prop);
    const fieldPath = joinFieldPath(path, key);
    const hasOwn = Object.hasOwn(value, key);
    const fieldVal = hasOwn ? value[key] : undefined;

    if (!hasOwn || fieldVal === undefined) {
      if (isOptional || allowsUndefined(propType)) {
        continue;
      }
      errors.push(
        makeError(fieldPath, describeType(ctx, propType), "undefined"),
      );
      continue;
    }
    errors.push(
      ...validateAgainstType(ctx, fieldVal, propType, fieldPath, activeStack),
    );
  }

  const stringIndex = ctx.checker.getIndexInfoOfType(type, ts.IndexKind.String);
  if (stringIndex !== undefined) {
    for (const [key, entryVal] of Object.entries(value)) {
      if (namedKeys.has(key)) {
        continue;
      }
      errors.push(
        ...validateAgainstType(
          ctx,
          entryVal,
          stringIndex.type,
          joinFieldPath(path, key),
          activeStack,
        ),
      );
    }
  } else {
    const numberIndex = ctx.checker.getIndexInfoOfType(
      type,
      ts.IndexKind.Number,
    );
    if (numberIndex !== undefined) {
      for (const [key, entryVal] of Object.entries(value)) {
        if (namedKeys.has(key)) {
          continue;
        }
        if (/^-?\d+(?:\.\d+)?$/u.test(key)) {
          errors.push(
            ...validateAgainstType(
              ctx,
              entryVal,
              numberIndex.type,
              joinFieldPath(path, key),
              activeStack,
            ),
          );
        }
      }
    }
  }

  return errors;
}

function validateUnion(
  ctx: ContractTypeContext,
  value: unknown,
  type: ts.UnionType,
  path: string,
  activeStack: Map<object, Set<number>>,
): SchemaValidationError[] {
  const members = type.types;
  let acceptsNull = false;
  let acceptsUndefined = false;
  let acceptsTrue = false;
  let acceptsFalse = false;
  const nonNullish: ts.Type[] = [];

  for (const member of members) {
    if ((member.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0) {
      return [];
    }
    if ((member.flags & ts.TypeFlags.Null) !== 0) {
      acceptsNull = true;
      continue;
    }
    if ((member.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Void)) !== 0) {
      acceptsUndefined = true;
      continue;
    }
    if ((member.flags & ts.TypeFlags.BooleanLiteral) !== 0) {
      const text = ctx.checker.typeToString(member);
      if (text === "true") {
        acceptsTrue = true;
      } else if (text === "false") {
        acceptsFalse = true;
      }
    }
    nonNullish.push(member);
  }

  if (value === null) {
    return acceptsNull
      ? []
      : [makeError(path, describeType(ctx, type), "null")];
  }
  if (value === undefined) {
    return acceptsUndefined
      ? []
      : [makeError(path, describeType(ctx, type), "undefined")];
  }
  if (typeof value === "boolean" && acceptsTrue && acceptsFalse) {
    return [];
  }

  if (nonNullish.length === 0) {
    return [makeError(path, describeType(ctx, type), describeActual(value))];
  }
  if (nonNullish.length === 1) {
    const sole = atIndex(nonNullish, 0);
    if (sole !== undefined) {
      return validateAgainstType(ctx, value, sole, path, activeStack);
    }
  }

  // Fast pass: does any branch validate cleanly?
  const branchErrors: SchemaValidationError[][] = [];
  for (const member of nonNullish) {
    const errs = validateAgainstType(ctx, value, member, path, activeStack);
    if (errs.length === 0) {
      return [];
    }
    branchErrors.push(errs);
  }

  // If all non-nullish members are primitive literals, report a single crisp union error.
  if (nonNullish.every((m) => isLiteralOnlyType(m))) {
    return [makeError(path, describeType(ctx, type), describeActual(value))];
  }

  // Discriminated union: pinpoint the matching object variant's exact field errors.
  if (isPlainObject(value)) {
    const discErrors = findDiscriminantMatch(
      ctx,
      nonNullish,
      value,
      path,
      activeStack,
    );
    if (discErrors !== undefined) {
      return discErrors;
    }
  }

  // Otherwise choose the deepest / most specific matching branch (avoiding root-only type mismatches
  // when another branch actually matched the outer container type).
  const nestedBranches = branchErrors.filter((errs) =>
    errs.some((e) => e.path !== path),
  );
  if (nestedBranches.length > 0) {
    nestedBranches.sort((a, b) => a.length - b.length);
    const best = atIndex(nestedBranches, 0);
    if (best !== undefined) {
      return best;
    }
  }

  return [makeError(path, describeType(ctx, type), describeActual(value))];
}

function validateAgainstType(
  ctx: ContractTypeContext,
  value: unknown,
  type: ts.Type,
  path: string,
  activeStack: Map<object, Set<number>>,
): SchemaValidationError[] {
  const flags = type.flags;

  // Explicitly allowed top types.
  if ((flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0) {
    return [];
  }
  if ((flags & ts.TypeFlags.Never) !== 0) {
    return [makeError(path, "never", describeActual(value))];
  }
  if ((flags & ts.TypeFlags.Null) !== 0) {
    return value === null
      ? []
      : [makeError(path, "null", describeActual(value))];
  }
  if ((flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Void)) !== 0) {
    return value === undefined
      ? []
      : [makeError(path, "undefined", describeActual(value))];
  }
  if (type.isStringLiteral()) {
    return value === type.value
      ? []
      : [makeError(path, JSON.stringify(type.value), describeActual(value))];
  }
  if (type.isNumberLiteral()) {
    return value === type.value
      ? []
      : [makeError(path, String(type.value), describeActual(value))];
  }
  if ((flags & ts.TypeFlags.BooleanLiteral) !== 0) {
    const expectedText = ctx.checker.typeToString(type);
    const expectedBool = expectedText === "true";
    return value === expectedBool
      ? []
      : [makeError(path, expectedText, describeActual(value))];
  }
  if ((flags & ts.TypeFlags.String) !== 0) {
    return typeof value === "string"
      ? []
      : [makeError(path, "string", describeActual(value))];
  }
  if ((flags & ts.TypeFlags.Number) !== 0) {
    return typeof value === "number" && Number.isFinite(value)
      ? []
      : [makeError(path, "number", describeActual(value))];
  }
  if ((flags & ts.TypeFlags.Boolean) !== 0) {
    return typeof value === "boolean"
      ? []
      : [makeError(path, "boolean", describeActual(value))];
  }
  if ((flags & ts.TypeFlags.BigInt) !== 0) {
    return typeof value === "bigint"
      ? []
      : [makeError(path, "bigint", describeActual(value))];
  }
  if ((flags & (ts.TypeFlags.ESSymbol | ts.TypeFlags.UniqueESSymbol)) !== 0) {
    return typeof value === "symbol"
      ? []
      : [makeError(path, "symbol", describeActual(value))];
  }
  if (isTemplateLiteralType(type)) {
    if (typeof value !== "string") {
      return [makeError(path, describeType(ctx, type), describeActual(value))];
    }
    return matchesTemplateLiteral(ctx, type, value)
      ? []
      : [makeError(path, describeType(ctx, type), describeActual(value))];
  }

  // Cycle detection via `(typeId, value)` active recursion set for object/array values.
  const isTrackableObject = typeof value === "object" && value !== null;
  const typeId = isTrackableObject ? getTypeId(ctx, type) : 0;
  let seenForObj: Set<number> | undefined = undefined;
  if (isTrackableObject) {
    seenForObj = activeStack.get(value);
    if (seenForObj?.has(typeId) === true) {
      return [];
    }
    if (seenForObj === undefined) {
      seenForObj = new Set<number>();
      activeStack.set(value, seenForObj);
    }
    seenForObj.add(typeId);
  }

  try {
    if (type.isUnion()) {
      return validateUnion(ctx, value, type, path, activeStack);
    }
    if (type.isIntersection()) {
      const errors: SchemaValidationError[] = [];
      for (const member of type.types) {
        errors.push(
          ...validateAgainstType(ctx, value, member, path, activeStack),
        );
      }
      return errors;
    }
    if (ctx.checker.isTupleType(type)) {
      return validateTuple(ctx, value, type, path, activeStack);
    }
    if (ctx.checker.isArrayType(type)) {
      return validateArray(ctx, value, type, path, activeStack);
    }
    if ((flags & ts.TypeFlags.NonPrimitive) !== 0) {
      return typeof value === "object" && value !== null
        ? []
        : [makeError(path, "object", describeActual(value))];
    }
    if ((flags & ts.TypeFlags.Object) !== 0) {
      return validateObject(ctx, value, type, path, activeStack);
    }
    return [];
  } finally {
    if (isTrackableObject && seenForObj !== undefined) {
      seenForObj.delete(typeId);
      if (seenForObj.size === 0) {
        activeStack.delete(value);
      }
    }
  }
}

function resolveOperationType(
  ctx: ContractTypeContext,
  rootMap: ts.Type,
  mapName: string,
  target: string,
  action: string,
): { readonly type?: ts.Type; readonly error?: SchemaValidationError } {
  const path = `${target}.${action}`;
  const targetSym = rootMap.getProperty(target);
  if (targetSym === undefined) {
    return {
      error: makeError(
        path,
        `declared operation target in ${mapName}`,
        JSON.stringify(target),
        `${path}: unknown operation target "${target}" in ${mapName}`,
      ),
    };
  }
  const targetType = ctx.checker.getTypeOfSymbol(targetSym);
  const actionSym = targetType.getProperty(action);
  if (actionSym === undefined) {
    return {
      error: makeError(
        path,
        `declared action on "${target}" in ${mapName}`,
        JSON.stringify(action),
        `${path}: unknown action "${action}" on target "${target}" in ${mapName}`,
      ),
    };
  }
  return { type: ctx.checker.getTypeOfSymbol(actionSym) };
}

function resolveStateSectionType(
  ctx: ContractTypeContext,
  target: string,
  section: string,
): { readonly type?: ts.Type; readonly error?: SchemaValidationError } {
  const path = `${target}.${section}`;
  const isStatic = Object.hasOwn(STATE_TARGET_SECTIONS, target);
  const dynamicPattern = isStatic ? undefined : stateTargetPattern(target);
  if (!isStatic && dynamicPattern === undefined) {
    return {
      error: makeError(
        path,
        "known static or dynamic state target",
        JSON.stringify(target),
        `${path}: unknown state target "${target}"`,
      ),
    };
  }
  const container = isStatic
    ? ctx.staticStatePayloads
    : ctx.dynamicStatePayloads;
  const lookupKey = isStatic ? target : (dynamicPattern ?? target);
  const targetSym = container.getProperty(lookupKey);
  if (targetSym === undefined) {
    return {
      error: makeError(
        path,
        `state payload map for "${lookupKey}"`,
        "undefined",
        `${path}: missing payload definition for state target "${lookupKey}"`,
      ),
    };
  }
  const targetSectionsType = ctx.checker.getTypeOfSymbol(targetSym);
  const sectionSym = targetSectionsType.getProperty(section);
  if (sectionSym === undefined) {
    return {
      error: makeError(
        path,
        `declared section of "${lookupKey}"`,
        JSON.stringify(section),
        `${path}: unknown state section "${section}" for target "${target}"`,
      ),
    };
  }
  return { type: ctx.checker.getTypeOfSymbol(sectionSym) };
}

/** Validate an operation reply payload against `OperationResults[target][action]`. */
export function validateOperationResult(
  target: string,
  action: string,
  value: unknown,
): SchemaValidationError[] {
  const ctx = getContext();
  const resolved = resolveOperationType(
    ctx,
    ctx.operationResults,
    "OperationResults",
    target,
    action,
  );
  if (resolved.error !== undefined) {
    return [resolved.error];
  }
  if (resolved.type === undefined) {
    return [];
  }
  return validateAgainstType(
    ctx,
    value,
    resolved.type,
    `${target}.${action}`,
    new Map(),
  );
}

/** Validate an operation call argument object against `OperationArgs[target][action]`. */
export function validateOperationArgs(
  target: string,
  action: string,
  value: unknown,
): SchemaValidationError[] {
  const ctx = getContext();
  const resolved = resolveOperationType(
    ctx,
    ctx.operationArgs,
    "OperationArgs",
    target,
    action,
  );
  if (resolved.error !== undefined) {
    return [resolved.error];
  }
  if (resolved.type === undefined) {
    return [];
  }
  return validateAgainstType(
    ctx,
    value,
    resolved.type,
    `${target}.${action}`,
    new Map(),
  );
}

/**
 * Validate a single state section payload against `StaticStateSectionPayloads[target][section]`
 * or `DynamicStateSectionPayloads[stateTargetPattern(target)][section]`.
 */
export function validateStateSection(
  target: string,
  section: string,
  value: unknown,
): SchemaValidationError[] {
  const ctx = getContext();
  const resolved = resolveStateSectionType(ctx, target, section);
  if (resolved.error !== undefined) {
    return [resolved.error];
  }
  if (resolved.type === undefined) {
    return [];
  }
  return validateAgainstType(
    ctx,
    value,
    resolved.type,
    `${target}.${section}`,
    new Map(),
  );
}

/**
 * Validate a full target snapshot's `sections` map:
 * - rejects unknown state targets,
 * - rejects unexpected/extra section keys not declared in `STATE_TARGET_SECTIONS` / `DYNAMIC_STATE_TARGET_SECTIONS`,
 * - rejects missing required sections (allowing `OptionalSectionOf` sections to be absent when `options.allowPartialOptional === true`),
 * - validates every present section payload against its TypeScript contract type.
 */
export function validateStateSnapshot(
  target: string,
  sections: Record<string, unknown>,
  options?: StateSnapshotValidationOptions,
): SchemaValidationError[] {
  const declaredSections = sectionsOfStateTarget(target);
  if (declaredSections === undefined) {
    return [
      makeError(
        target,
        "known static or dynamic state target",
        JSON.stringify(target),
        `${target}: unknown state target "${target}"`,
      ),
    ];
  }

  const pattern = stateTargetPattern(target);
  const optionalSet =
    options?.allowPartialOptional === true && pattern !== undefined
      ? OPTIONAL_DYNAMIC_SECTIONS[pattern]
      : undefined;

  const declaredSet = new Set<string>(declaredSections);
  const errors: SchemaValidationError[] = [];

  for (const key of Object.keys(sections)) {
    if (!declaredSet.has(key)) {
      errors.push(
        makeError(
          `${target}.${key}`,
          `one of [${declaredSections.join(", ")}]`,
          JSON.stringify(key),
          `${target}.${key}: unexpected state section "${key}" for target "${target}"`,
        ),
      );
    }
  }

  for (const section of declaredSections) {
    if (!Object.hasOwn(sections, section)) {
      if (optionalSet?.has(section) === true) {
        continue;
      }
      errors.push(
        makeError(
          `${target}.${section}`,
          "present state section",
          "undefined",
          `${target}.${section}: missing required state section "${section}" for target "${target}"`,
        ),
      );
      continue;
    }
    errors.push(...validateStateSection(target, section, sections[section]));
  }

  return errors;
}

/**
 * Validate a value against any named exported type from `@yuki/client-contracts`
 * (useful for verifying recursive/shared contract types directly).
 */
export function validateExportedType(
  typeName: string,
  value: unknown,
): SchemaValidationError[] {
  const ctx = getContext();
  if (!ctx.exportsByName.has(typeName)) {
    return [
      makeError(
        typeName,
        "exported type in @yuki/client-contracts",
        JSON.stringify(typeName),
        `${typeName}: unknown exported type "${typeName}" in @yuki/client-contracts`,
      ),
    ];
  }
  const type = loadExportedType(ctx.checker, ctx.exportsByName, typeName);
  return validateAgainstType(ctx, value, type, typeName, new Map());
}

/** Expose dynamic section catalog keys for diagnostics and parity checks. */
export const KNOWN_DYNAMIC_PATTERNS: readonly DynamicStateTargetPattern[] =
  Object.keys(DYNAMIC_STATE_TARGET_SECTIONS).filter(
    (key): key is DynamicStateTargetPattern =>
      Object.hasOwn(DYNAMIC_STATE_TARGET_SECTIONS, key),
  );
