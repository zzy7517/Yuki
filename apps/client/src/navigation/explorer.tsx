import type { IconName } from "../components/icons";
import { Image, View } from "nsh";
import { colors, Icon, Label, row, Screen } from "../components";
import { classic, classicEdge, Skin } from "../components/window-style";
import { icon, space } from "../components/tokens";
import { uiText } from "../i18n";
import { useFeatures } from "../services/features";
import { useHost } from "../services/host";

// Drawn on a 16-pixel grid. Use the same silhouettes at both densities, with
// hard black keylines on the 98 desktop and softer blue outlines in Luna.
const artwork: Partial<Record<IconName, string>> = {
  folder: `<path d="M1 3h5l2 2h7v9H1z" fill="#e5a72f"/><path fill="#fff296" d="M1 6h14v8H1z"/><path stroke="white" d="M2 7h12"/>`,
  chat: `<path d="M5 5h10v7h-2v2l-3-2H5z" fill="#6bc9d8"/><path d="M1 2h11v7H6l-3 3V9H1z" fill="white"/><path d="M3 5h7M3 7h4"/>`,
  bell: `<path fill="#ffec95" d="M1 3h14v10H1z"/><path fill="white" d="M1 3h14L8 9z"/><path d="M1 13l5-5m4 0 5 5"/>`,
  tasks: `<path fill="white" d="M2 2h12v13H2z"/><path fill="#b9b9b9" d="M5 1h6v3H5z"/><path d="M8 7h4m-4 4h4"/><path stroke="#006700" stroke-width="1.5" d="M3 6l2 2 2-3m-4 6 2 2 2-3"/>`,
  gitBranch: `<path fill="none" stroke-width="2" d="M4 4v9m0-4 8-2V4"/><path fill="#68ccec" d="M2 1h4v4H2zm0 10h4v4H2z"/><path fill="#80d585" d="M10 1h4v4h-4z"/>`,
  routines: `<circle cx="8" cy="8" r="7" fill="#68ccec"/><circle cx="8" cy="8" r="5" fill="white"/><path d="M8 4v4l3 2" fill="none"/>`,
  plugins: `<path fill="#8bd575" d="M2 3h4V2a2 2 0 0 1 4 0v1h3v4a2 2 0 1 1 0 4v3H9a2 2 0 1 0-4 0H2z"/>`,
  settings: `<path fill="#c0c0c0" d="M1 2h14v12H1z"/><path d="M4 4v8m4-8v8m4-8v8"/><path fill="#74bcf4" d="M3 8h2v2H3zm4-3h2v2H7zm4 4h2v2h-2z"/>`,
};

export function NavIcon(props: {
  name: IconName;
  size: number;
  tone?: "ink" | "muted";
  testID?: string;
}) {
  const skin = Skin();
  const layout = Screen();
  const picture = (): string | false | undefined =>
    layout() !== "phone" && classic(skin()) && artwork[props.name];
  const size = (): number => Math.max(icon.md, props.size);
  return (
    <If when={picture()} else={<Icon {...props} />}>
      {(paths) => (
        <Image
          testID={props.testID}
          accessibilityElementsHidden
          fadeDuration={0}
          style={{ width: size(), height: size(), flexShrink: 0 }}
          src={`data:image/svg+xml,${encodeURIComponent(
            `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><g stroke="${skin() === "xp" ? "#31547f" : "#111111"}" fill="none" transform="translate(.5 .5)">${paths()}</g></svg>`,
          )}`}
        />
      )}
    </If>
  );
}

export function ExplorerStatus() {
  const host = useHost();
  const features = useFeatures();
  const c = colors();
  const field = () => ({
    ...classicEdge(true),
    paddingHorizontal: space[8],
    paddingVertical: space[1],
    backgroundColor: c().surface,
  });
  return (
    <View
      testID="explorer-status"
      style={{ ...row, flexShrink: 0, gap: space[2], padding: space[8] }}
    >
      <If when={features.projects()}>
        <View style={{ ...field(), flex: 1 }}>
          <Label variant="caption">
            {uiText("explorerProjects", {
              count: host
                .projects()
                .filter((p) => p.kind === "project" && !p.archived).length,
            })}
          </Label>
        </View>
      </If>
      <View style={{ ...field(), flexGrow: features.projects() ? 0 : 1 }}>
        <Label variant="caption">
          {uiText("explorerChats", {
            count: host
              .conversations()
              .filter((g) => g.kind === "group" && !g.archived).length,
          })}
        </Label>
      </View>
    </View>
  );
}
