import {
  validWorkspaceSearch,
  type WorkspaceMatch,
  type WorkspaceSearch,
  type WorkspaceSearchResult,
} from "@yuki/client-contracts";
import {
  cleanup,
  computed,
  effect,
  type JSX,
  Scroll,
  signal,
  type Signal,
  View,
} from "nsh";
import { Button, colors, focusRing, grow, Label, row } from "../../components";
import { control, space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { bindListKeys, createRovingFocus } from "../../ui/behaviors";
import { popupShowing } from "../../ui/behaviors/dismissable";
import { FailureLine, readingWords } from "./workspace-failure";
import { codeOf, workspaceProblem } from "./workspace-policy";
import type { WorkspaceState } from "./workspace-state";

type SearchState = Pick<WorkspaceState, "canSearch" | "search" | "searchScope">;

interface CodeSearch {
  busy: () => boolean;
  error: Signal<string>;
  result: () => WorkspaceSearchResult | undefined;
  run: (
    request: WorkspaceSearch,
    resolve?: (hit: WorkspaceMatch) => void,
  ) => Promise<void>;
  clear: () => void;
  visible: () => boolean;
}

/** A request belongs to this view, checkout and branch. Closing it also cancels any automatic jump. */
export function createCodeSearch(state: SearchState): CodeSearch {
  const busy = signal(false);
  const failure = signal("");
  const result = signal<WorkspaceSearchResult>();
  let sequence = 0;
  function clear(): void {
    sequence++;
    busy.set(false);
    failure.set("");
    result.set(undefined);
  }
  cleanup(() => {
    sequence++;
  });
  effect(() => {
    state.searchScope();
    clear();
  });
  async function run(
    request: WorkspaceSearch,
    resolve?: (match: WorkspaceMatch) => void,
  ): Promise<void> {
    clear();
    if (!state.canSearch()) {
      return;
    }
    if (!validWorkspaceSearch(request)) {
      failure.set(uiText("workspaceSearchInvalid"));
      return;
    }
    const id = sequence;
    const scope = state.searchScope();
    const current = (): boolean =>
      id === sequence && scope === state.searchScope();
    busy.set(true);
    try {
      const found = await state.search(request);
      if (!current()) {
        return;
      }
      const hit = found.matches.at(0);
      if (resolve && hit && found.matches.length === 1 && !found.truncated) {
        resolve(hit);
      } else {
        result.set(found);
      }
    } catch (error) {
      if (current()) {
        failure.set(
          codeOf(error) === "unsupported"
            ? uiText("workspaceSearchUpgrade")
            : workspaceProblem(error),
        );
      }
    } finally {
      if (current()) {
        busy.set(false);
      }
    }
  }
  return {
    busy,
    error: failure,
    result,
    run,
    clear,
    visible: (): boolean =>
      busy() || failure() !== "" || result() !== undefined,
  };
}

export function SearchResults(props: {
  search: ReturnType<typeof createCodeSearch>;
  onOpen: (match: WorkspaceMatch) => void;
  title?: string;
}): JSX.Element {
  const c = colors();
  const search = props.search;
  const rows = computed(
    () =>
      search.result()?.matches.map((hit) => ({
        id: `${hit.path}:${hit.line}`,
        hit,
      })) ?? [],
  );
  const roving = createRovingFocus({ orientation: "vertical", items: rows });
  const focused = signal(false);
  bindListKeys(roving, {
    active: () => focused() && rows().length > 0 && !popupShowing(),
  });
  return (
    <View style={{ ...grow, minHeight: 0 }}>
      <If when={props.title}>
        <View
          style={{ ...row, alignItems: "center", paddingHorizontal: space[8] }}
        >
          <Label variant="small" lines={1} style={{ flex: 1 }}>
            {props.title}
          </Label>
          <Button
            label={uiText("close")}
            icon="close"
            iconOnly
            tone="ghost"
            size={control.sm}
            onPress={search.clear}
          />
        </View>
      </If>
      <If when={search.busy()}>
        <Label variant="small" tone="muted" style={{ padding: space[8] }}>
          {readingWords()}
        </Label>
      </If>
      <If when={search.error()}>
        <FailureLine text={search.error()} />
      </If>
      <If when={search.result()}>
        {(result) => (
          <>
            <If when={result().matches.length === 0 || result().truncated}>
              <Label variant="small" tone="muted" style={{ padding: space[8] }}>
                {uiText(
                  result().truncated
                    ? "workspaceSearchPartial"
                    : "workspaceSearchEmpty",
                )}
              </Label>
            </If>
            <Scroll style={{ ...grow, minHeight: 0 }}>
              <Each of={rows()} key={(item) => item.id}>
                {(item) => (
                  <View
                    ref={(node) => {
                      roving.register(item().id, node);
                    }}
                    focusable={roving.isTabStop(item().id)}
                    onFocusIn={() => {
                      focused.set(true);
                    }}
                    onFocusOut={() => {
                      focused.set(false);
                    }}
                    role="button"
                    accessibilityLabel={item().id}
                    onPress={() => {
                      props.onOpen(item().hit);
                    }}
                    hoverStyle={{ backgroundColor: c().selectedSoft }}
                    focusVisibleStyle={focusRing(c(), "inset")}
                    style={{
                      paddingHorizontal: space[12],
                      paddingVertical: space[4],
                      gap: space[2],
                      cursor: "pointer",
                    }}
                  >
                    <Label variant="caption" tone="muted" mono lines={1}>
                      {item().id}
                    </Label>
                    <Label variant="small" mono lines={1}>
                      {item().hit.text}
                    </Label>
                  </View>
                )}
              </Each>
            </Scroll>
          </>
        )}
      </If>
    </View>
  );
}
