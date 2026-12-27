import { type WorkspaceMatch, workspaceNameAt } from "@yuki/client-contracts";
import { computed, effect, type JSX, signal, View } from "nsh";
import type { EditorPosition } from "nsh/base";
import { Button, row } from "../../components";
import { control, space } from "../../components/tokens";
import { uiText } from "../../i18n";
import {
  createDismissable,
  popupShowing,
} from "../../ui/behaviors/dismissable";
import {
  actionName,
  bindWorkspaceShortcut,
  shortcutHint,
} from "../../ui/behaviors/workspace-shortcuts";
import { createCodeSearch, SearchResults } from "./workspace-search";
import type { CodeLocation, WorkspaceState } from "./workspace-state";

export type NavigationState = Pick<
  WorkspaceState,
  | "canSearch"
  | "search"
  | "searchScope"
  | "file"
  | "text"
  | "trackCaret"
  | "position"
  | "previousLocation"
  | "cursor"
  | "goBack"
  | "rememberLocation"
  | "goTo"
>;

export function createCodeNavigation(
  state: NavigationState,
  active?: () => boolean,
): Navigation {
  const search = createCodeSearch(state);
  const title = signal("");
  const enabled = computed(
    (): boolean =>
      state.canSearch() &&
      state.file()?.kind === "text" &&
      (!active || active()),
  );
  let lookupSource:
    | { origin: CodeLocation; mode: "definition" | "references"; query: string }
    | undefined = undefined;
  const focus = signal(false);
  function atSource(point: EditorPosition): boolean {
    const origin = lookupSource?.origin;
    return origin?.line === point.line + 1 && origin.column === point.column;
  }
  function track(point: EditorPosition): void {
    if (search.busy() && !atSource(point)) {
      search.clear();
    }
    state.trackCaret(point.line + 1, point.column);
  }
  effect(() => {
    state.text();
    enabled();
    state.position();
    popupShowing();
    search.clear();
  });

  function jump(hit: WorkspaceMatch): void {
    if (!lookupSource || !enabled()) {
      return;
    }
    const { origin, query } = lookupSource;
    search.clear();
    // Invoking Go to definition on the name itself must not add a step to the way back.
    if (
      origin.path === hit.path &&
      origin.line === hit.line &&
      origin.column >= hit.column &&
      origin.column <= hit.column + query.length
    ) {
      return;
    }
    state.rememberLocation(origin);
    state.goTo({ path: hit.path, line: hit.line, column: hit.column });
  }

  function lookup(
    mode: "definition" | "references",
    position?: EditorPosition,
  ): void {
    const caret = state.cursor();
    const point = position ?? {
      line: (caret?.line ?? 1) - 1,
      column: caret?.column ?? 0,
    };
    const file = state.file();
    if (
      !enabled() ||
      !file ||
      (search.busy() && lookupSource?.mode === mode && atSource(point))
    ) {
      return;
    }
    const query = workspaceNameAt(
      state.text().split("\n")[point.line] ?? "",
      point.column,
    );
    if (!query) {
      search.clear();
      title.set(actionName(mode));
      search.error.set(uiText("workspaceChooseSymbol"));
      return;
    }
    lookupSource = {
      origin: { path: file.path, line: point.line + 1, column: point.column },
      mode,
      query,
    };
    title.set(`${actionName(mode)} · ${query}`);
    void search.run({ mode, query }, mode === "definition" ? jump : undefined);
  }
  function back(): void {
    if (!enabled()) {
      return;
    }
    search.clear();
    state.goBack();
  }
  function definition(point?: EditorPosition): void {
    lookup("definition", point);
  }
  function references(): void {
    lookup("references");
  }
  effect(() => {
    if (!enabled() || !focus()) {
      return;
    }
    bindWorkspaceShortcut("definition", () => {
      definition();
    });
    bindWorkspaceShortcut("references", references);
    bindWorkspaceShortcut("codeBack", back);
  });
  return {
    onFocus: (focused): void => {
      focus.set(focused);
    },
    search,
    title,
    track,
    jump,
    definition,
    references,
    back,
    enabled,
    previous: state.previousLocation,
  };
}

interface Navigation {
  onFocus: (focused: boolean) => void;
  search: ReturnType<typeof createCodeSearch>;
  title: () => string;
  track: (point: EditorPosition) => void;
  jump: (hit: WorkspaceMatch) => void;
  definition: (point?: EditorPosition) => void;
  references: () => void;
  back: () => void;
  enabled: () => boolean;
  previous: NavigationState["previousLocation"];
}

export function CodeActions(props: { navigation: Navigation }): JSX.Element {
  const nav = props.navigation;
  return (
    <View style={{ ...row, gap: space[2], alignItems: "center" }}>
      <Button
        label={uiText("workspaceGoBack")}
        icon="arrowLeft"
        iconOnly
        tone="ghost"
        size={control.sm}
        disabled={!nav.previous()}
        onPress={nav.back}
        tooltip={shortcutHint("codeBack")}
      />
      <Button
        label={uiText("workspaceDefinition")}
        icon="link"
        iconOnly
        tone="ghost"
        size={control.sm}
        onPress={nav.definition}
        tooltip={shortcutHint("definition")}
      />
      <Button
        label={uiText("workspaceReferences")}
        icon="gitBranch"
        iconOnly
        tone="ghost"
        size={control.sm}
        onPress={nav.references}
        tooltip={shortcutHint("references")}
      />
    </View>
  );
}

export function CodeResults(props: { navigation: Navigation }): JSX.Element {
  const nav = props.navigation;
  createDismissable({ onDismiss: nav.search.clear });
  return (
    <View
      style={{
        flex: 1,
        minHeight: control.touch,
        maxHeight: control.touch * 5,
      }}
    >
      <SearchResults
        title={nav.title()}
        search={nav.search}
        onOpen={nav.jump}
      />
    </View>
  );
}
