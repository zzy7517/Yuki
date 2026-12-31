import {
  Button,
  Icon,
  Label,
  Selectable,
  colors,
  row,
  border,
  control,
  icon,
  radius,
  space,
  weight,
  Badge,
} from "../../ui";
import type {
  GenerativeUiDiffRefResult,
  WorkspaceDiffHunk,
} from "@yuki/client-contracts";
import {
  View,
  cleanup,
  computed,
  effect,
  signal,
  untracked,
  type JSX,
} from "nsh";
import { SkeletonBar } from "../../components";
import { PatchPreview, type DiffAnnotation } from "../../ui/diff-view";

import { uiText } from "../../i18n";
import type { OpenReference } from "../../pages/chat/workspace-links";
import { useHost } from "../../services/host";
import { problemText } from "../../services/problem-text";

import { type OpenUiDiffAnnotation } from "./model";

const diffSkeletonHeight = 96;
const diffSigns = { add: "+", del: "-", context: " " };
const DIFF_REF_CACHE_MAX = 128;
const DIFF_REF_FRESH_TTL_MS = 10_000;

interface CachedDiffRefEntry {
  result: GenerativeUiDiffRefResult;
  cachedAt: number;
}

interface HostDiffRefCache {
  entries: Map<string, CachedDiffRefEntry>;
  inflight: Map<string, Promise<GenerativeUiDiffRefResult>>;
}

/**
 * Per-host bounded LRU + in-flight dedupe cache for `DiffRef` results.
 * Keyed by the host instance via `WeakMap` so cached diffs survive conversation
 * switches and list recycling while staying isolated across hosts and tests.
 */
const diffRefCaches = new WeakMap<object, HostDiffRefCache>();

function hostDiffRefCache(host: object): HostDiffRefCache {
  let cache = diffRefCaches.get(host);
  if (!cache) {
    cache = { entries: new Map(), inflight: new Map() };
    diffRefCaches.set(host, cache);
  }
  return cache;
}

function readCachedDiffRef(
  cache: HostDiffRefCache,
  key: string,
): CachedDiffRefEntry | undefined {
  const entry = cache.entries.get(key);
  if (!entry) {
    return undefined;
  }
  cache.entries.delete(key);
  cache.entries.set(key, entry);
  return entry;
}

function writeCachedDiffRef(
  cache: HostDiffRefCache,
  key: string,
  result: GenerativeUiDiffRefResult,
): void {
  cache.entries.delete(key);
  cache.entries.set(key, { result, cachedAt: Date.now() });
  while (cache.entries.size > DIFF_REF_CACHE_MAX) {
    const oldest = cache.entries.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    cache.entries.delete(oldest);
  }
}

function sameDiffRefResult(
  a: GenerativeUiDiffRefResult,
  b: GenerativeUiDiffRefResult,
): boolean {
  return (
    a.file === b.file &&
    a.headSha === b.headSha &&
    a.branch === b.branch &&
    a.baseRef === b.baseRef &&
    a.plus === b.plus &&
    a.minus === b.minus &&
    a.binary === b.binary &&
    a.truncated === b.truncated &&
    a.hunks.length === b.hunks.length &&
    JSON.stringify(a.hunks) === JSON.stringify(b.hunks)
  );
}

export type UiBadgeTone = "neutral" | "blue" | "green" | "warning" | "red";

export function mapUiTone(tone: unknown): UiBadgeTone {
  switch (tone) {
    case "info":
      return "blue";
    case "success":
      return "green";
    case "warning":
      return "warning";
    case "danger":
      return "red";
    default:
      return "neutral";
  }
}

export function toneBorderColor(
  c: ReturnType<ReturnType<typeof colors>>,
  tone: unknown,
): string {
  switch (tone) {
    case "info":
      return c.blue;
    case "success":
      return c.green;
    case "warning":
      return c.warning;
    case "danger":
      return c.red;
    default:
      return c.border;
  }
}

export function AnnotationCard(props: {
  annotation: OpenUiDiffAnnotation;
}): JSX.Element {
  const c = colors();
  return (
    <View
      testID={`openui-annotation-${String(props.annotation.line)}`}
      style={{
        marginHorizontal: space[8],
        marginVertical: space[4],
        paddingHorizontal: space[12],
        paddingVertical: space[8],
        gap: space[4],
        borderRadius: radius.md,
        borderWidth: border.hair,
        borderLeftWidth: border.thick,
        borderColor: c().border,
        borderLeftColor: toneBorderColor(c(), props.annotation.tone),
        backgroundColor: c().canvas,
      }}
    >
      <View
        style={{
          ...row,
          alignItems: "center",
          gap: space[8],
          flexWrap: "wrap",
        }}
      >
        <Badge
          label={props.annotation.label || uiText("openUiNote")}
          tone={mapUiTone(props.annotation.tone)}
          size="caption"
        />
        <If when={props.annotation.line > 0}>
          <Label variant="caption" mono tone="faint">
            {`L${String(props.annotation.line)}`}
          </Label>
        </If>
      </View>
      <If when={Boolean(props.annotation.body)}>
        <Selectable>
          <Label variant="small" tone="mutedInk">
            {props.annotation.body}
          </Label>
        </Selectable>
      </If>
    </View>
  );
}

export function InlineDiffBlock(props: {
  file: string;
  hunks: readonly WorkspaceDiffHunk[];
  plus: number;
  minus: number;
  summary?: string;
  truncated?: boolean;
  annotations: readonly OpenUiDiffAnnotation[];
  onOpenFile?: OpenReference;
}): JSX.Element {
  const c = colors();
  // NSH's patch annotation indices count only supplied lines on each side, from zero.
  // Git line numbers are one-based and can skip large gaps between hunks.
  const preview = computed(() => {
    const lines: string[] = [];
    const old = new Map<number, number>();
    const next = new Map<number, number>();
    let oldIndex = 0;
    let newIndex = 0;
    for (const hunk of props.hunks) {
      const header = lines.length;
      const oldBase = oldIndex;
      const newBase = newIndex;
      lines.push("");
      for (const line of hunk.lines) {
        if (line.kind !== "add") {
          const number = hunk.oldStart + (oldIndex - oldBase);
          if (!old.has(number)) {
            old.set(number, oldIndex);
          }
          oldIndex += 1;
        }
        if (line.kind !== "del") {
          const number = hunk.newStart + (newIndex - newBase);
          if (!next.has(number)) {
            next.set(number, newIndex);
          }
          newIndex += 1;
        }
        lines.push(`${diffSigns[line.kind]}${line.text}`);
      }
      // A partial host reply may carry the original hunk's counts.
      const before = `${String(hunk.oldStart)},${String(oldIndex - oldBase)}`;
      const after = `${String(hunk.newStart)},${String(newIndex - newBase)}`;
      lines[header] = `@@ -${before} +${after} @@ ${hunk.heading}`;
    }
    const anchors: DiffAnnotation[] = [];
    const hunkLevel: OpenUiDiffAnnotation[] = [];
    const unanchored: OpenUiDiffAnnotation[] = [];
    props.annotations.forEach((ann, index) => {
      const current = next.get(ann.line);
      const line = current ?? old.get(ann.line);
      if (ann.line <= 0) {
        hunkLevel.push(ann);
      } else if (line === undefined) {
        unanchored.push(ann);
      } else {
        anchors.push({
          id: String(index),
          line,
          side: current === undefined ? "old" : "new",
        });
      }
    });
    return { patch: `${lines.join("\n")}\n`, anchors, hunkLevel, unanchored };
  });

  const firstLine = (): number => props.hunks[0]?.newStart ?? 1;

  return (
    <View
      testID={`openui-diff-${props.file}`}
      style={{
        borderWidth: border.hair,
        borderColor: c().border,
        borderRadius: radius.md,
        backgroundColor: c().surface,
        overflow: "hidden",
      }}
    >
      <View
        style={{
          ...row,
          alignItems: "center",
          justifyContent: "space-between",
          gap: space[8],
          paddingHorizontal: space[12],
          paddingVertical: space[8],
          borderBottomWidth: border.hair,
          borderColor: c().border,
          backgroundColor: c().canvas,
        }}
      >
        <View
          style={{
            ...row,
            alignItems: "center",
            gap: space[8],
            flex: 1,
            minWidth: 0,
          }}
        >
          <Icon name="file" size={icon.sm} tone="muted" />
          <Label
            variant="small"
            mono
            weight={weight.medium}
            lines={1}
            style={{ flex: 1, minWidth: 0 }}
          >
            {props.file}
          </Label>
          <If when={props.plus > 0}>
            <Label variant="caption" mono tone="green">
              {`+${String(props.plus)}`}
            </Label>
          </If>
          <If when={props.minus > 0}>
            <Label variant="caption" mono tone="red">
              {`-${String(props.minus)}`}
            </Label>
          </If>
        </View>
        <If when={Boolean(props.onOpenFile)}>
          <Button
            label={uiText("openUiOpenFile")}
            icon="external"
            tone="ghost"
            size={control.sm}
            iconSize={icon.sm}
            labelVariant="caption"
            onPress={() =>
              props.onOpenFile?.({ path: props.file, line: firstLine() })
            }
          />
        </If>
      </View>

      <If when={Boolean(props.summary)}>
        <View
          style={{
            paddingHorizontal: space[12],
            paddingVertical: space[8],
            borderBottomWidth: border.hair,
            borderColor: c().border,
          }}
        >
          <Label variant="small" tone="mutedInk">
            {props.summary ?? ""}
          </Label>
        </View>
      </If>

      <Each of={preview().hunkLevel} key="index">
        {(ann) => <AnnotationCard annotation={ann()} />}
      </Each>

      <If when={props.hunks.length > 0}>
        <PatchPreview
          patch={preview().patch}
          file={props.file}
          annotations={preview().anchors}
          renderAnnotation={(anchor) => (
            <If when={props.annotations[Number(anchor.id)]}>
              {(ann) => <AnnotationCard annotation={ann()} />}
            </If>
          )}
        />
      </If>

      <Each of={preview().unanchored} key="index">
        {(ann) => <AnnotationCard annotation={ann()} />}
      </Each>

      <If when={Boolean(props.truncated)}>
        <View
          style={{
            paddingHorizontal: space[12],
            paddingVertical: space[8],
            borderTopWidth: border.hair,
            borderColor: c().border,
          }}
        >
          <Label variant="caption" tone="muted">
            {uiText("openUiDiffTruncated")}
          </Label>
        </View>
      </If>
    </View>
  );
}

/**
 * Resolves a live `DiffRef` through `generativeUi.resolveDiff`:
 * - Reuses a host-scoped bounded LRU cache across conversation reopenings and `$state` toggles.
 * - Coalesces concurrent requests for the same `(conversationId, file, hunkIndex, fromLine, toLine)`.
 * - Uses stale-while-revalidate when a cached entry ages past `DIFF_REF_FRESH_TTL_MS` so reopening
 *   renders instantaneously with zero skeleton flash while keeping workspace diffs fresh.
 * - Defers uncached offscreen RPCs until the message scrolls near the viewport or finishes streaming.
 */
export function LiveDiffRefBlock(props: {
  file: string;
  hunkIndex?: number;
  fromLine?: number;
  toLine?: number;
  summary?: string;
  annotations: readonly OpenUiDiffAnnotation[];
  conversationId?: string;
  streaming: boolean;
  nearViewport?: () => boolean;
  cache?: Map<string, GenerativeUiDiffRefResult>;
  onOpenFile?: OpenReference;
}): JSX.Element {
  const host = useHost();
  const shared = hostDiffRefCache(host);
  const c = colors();
  const cacheKey = (): string =>
    [
      props.conversationId ?? "",
      props.file,
      String(props.hunkIndex ?? ""),
      String(props.fromLine ?? ""),
      String(props.toLine ?? ""),
    ].join("\0");

  const readInitial = (): GenerativeUiDiffRefResult | undefined => {
    const key = cacheKey();
    return props.cache?.get(key) ?? readCachedDiffRef(shared, key)?.result;
  };
  const loading = signal(false);
  const error = signal<string | undefined>();
  const resolved = signal<GenerativeUiDiffRefResult | undefined>(
    untracked(readInitial),
  );
  const nearViewport = (): boolean => props.nearViewport?.() ?? true;

  let activeReq = 0;
  let disposed = false;
  cleanup(() => {
    disposed = true;
    activeReq += 1;
  });

  effect(() => {
    const file = props.file;
    const convId = props.conversationId;
    const hunkIndex = props.hunkIndex;
    const fromLine = props.fromLine;
    const toLine = props.toLine;
    const streaming = props.streaming;
    const inViewport = nearViewport();
    const key = cacheKey();

    if (!file || !host.can("generativeUi.resolveDiff")) {
      return;
    }
    const localCached = props.cache?.get(key);
    if (localCached) {
      untracked(() => {
        resolved.set(localCached);
        loading.set(false);
        error.set(undefined);
      });
      return;
    }
    const sharedEntry = readCachedDiffRef(shared, key);
    if (sharedEntry) {
      const fresh = Date.now() - sharedEntry.cachedAt < DIFF_REF_FRESH_TTL_MS;
      untracked(() => {
        resolved.set(sharedEntry.result);
        loading.set(false);
        error.set(undefined);
      });
      if (fresh || streaming || !inViewport) {
        return;
      }
      // Stale-while-revalidate in the background without flashing a skeleton.
      const req = ++activeReq;
      untracked(() => {
        let inflight = shared.inflight.get(key);
        if (!inflight) {
          inflight = (
            host.call as (
              target: string,
              action: string,
              args: Record<string, unknown>,
            ) => Promise<GenerativeUiDiffRefResult>
          )("generativeUi", "resolveDiff", {
            file,
            ...(convId !== undefined && convId !== ""
              ? { conversationId: convId }
              : {}),
            ...(hunkIndex !== undefined ? { hunkIndex } : {}),
            ...(fromLine !== undefined ? { fromLine } : {}),
            ...(toLine !== undefined ? { toLine } : {}),
          }).finally(() => {
            if (shared.inflight.get(key) === inflight) {
              shared.inflight.delete(key);
            }
          });
          shared.inflight.set(key, inflight);
        }
        void inflight
          .then((res) => {
            writeCachedDiffRef(shared, key, res);
            props.cache?.set(key, res);
            if (
              !disposed &&
              req === activeReq &&
              !sameDiffRefResult(sharedEntry.result, res)
            ) {
              resolved.set(res);
            }
          })
          .catch(() => {
            // Keep showing the last good cached diff on transient background refresh failures.
          });
      });
      return;
    }
    // Defer live workspace RPC until streaming settles and the card is near the viewport.
    if (streaming || !inViewport) {
      return;
    }
    const req = ++activeReq;
    untracked(() => {
      loading.set(true);
      error.set(undefined);
      let inflight = shared.inflight.get(key);
      if (!inflight) {
        inflight = (
          host.call as (
            target: string,
            action: string,
            args: Record<string, unknown>,
          ) => Promise<GenerativeUiDiffRefResult>
        )("generativeUi", "resolveDiff", {
          file,
          ...(convId !== undefined && convId !== ""
            ? { conversationId: convId }
            : {}),
          ...(hunkIndex !== undefined ? { hunkIndex } : {}),
          ...(fromLine !== undefined ? { fromLine } : {}),
          ...(toLine !== undefined ? { toLine } : {}),
        }).finally(() => {
          if (shared.inflight.get(key) === inflight) {
            shared.inflight.delete(key);
          }
        });
        shared.inflight.set(key, inflight);
      }
      void inflight
        .then((res) => {
          writeCachedDiffRef(shared, key, res);
          props.cache?.set(key, res);
          if (!disposed && req === activeReq) {
            resolved.set(res);
          }
        })
        .catch((err) => {
          if (!disposed && req === activeReq) {
            error.set(problemText(err));
          }
        })
        .finally(() => {
          if (!disposed && req === activeReq) {
            loading.set(false);
          }
        });
    });
  });

  const deferred = (): boolean =>
    !resolved() &&
    !props.streaming &&
    !nearViewport() &&
    (error() ?? "") === "";

  return (
    <View>
      <If when={loading() || deferred() || (props.streaming && !resolved())}>
        <SkeletonBar width="100%" height={diffSkeletonHeight} />
      </If>
      <If when={!loading() && Boolean(resolved())}>
        <If
          when={(resolved()?.hunks.length ?? 0) > 0}
          else={
            <View
              style={{
                padding: space[12],
                gap: space[4],
                borderWidth: border.hair,
                borderColor: c().border,
                borderRadius: radius.md,
                backgroundColor: c().surface,
              }}
            >
              <Label variant="small" mono weight={weight.medium}>
                {props.file}
              </Label>
              <Label variant="caption" tone="muted">
                {uiText("openUiDiffEmpty")}
              </Label>
              <Each of={props.annotations} key="index">
                {(ann) => <AnnotationCard annotation={ann()} />}
              </Each>
            </View>
          }
        >
          <InlineDiffBlock
            file={resolved()?.file ?? props.file}
            hunks={resolved()?.hunks ?? []}
            plus={resolved()?.plus ?? 0}
            minus={resolved()?.minus ?? 0}
            summary={props.summary}
            truncated={resolved()?.truncated}
            annotations={props.annotations}
            onOpenFile={props.onOpenFile}
          />
        </If>
      </If>
      <If when={!loading() && !deferred() && !props.streaming && !resolved()}>
        <View
          style={{
            padding: space[12],
            gap: space[4],
            borderWidth: border.hair,
            borderColor: c().border,
            borderRadius: radius.md,
            backgroundColor: c().surface,
          }}
        >
          <View
            style={{
              ...row,
              alignItems: "center",
              justifyContent: "space-between",
              gap: space[8],
            }}
          >
            <Label variant="small" mono weight={weight.medium}>
              {props.file}
            </Label>
            <If when={Boolean(props.onOpenFile)}>
              <Button
                label={uiText("openUiOpenFile")}
                icon="external"
                tone="ghost"
                size={control.sm}
                iconSize={icon.sm}
                labelVariant="caption"
                onPress={() => props.onOpenFile?.({ path: props.file })}
              />
            </If>
          </View>
          <Label variant="caption" tone="muted">
            {error() ?? uiText("openUiDiffUnavailable")}
          </Label>
          <Each of={props.annotations} key="index">
            {(ann) => <AnnotationCard annotation={ann()} />}
          </Each>
        </View>
      </If>
    </View>
  );
}
