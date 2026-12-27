import { Icon, icon } from "../../../ui";
import type {
  TextViewCustomNode,
  TextViewDocument,
  TextViewInline,
} from "nsh/base";
import type { TextPlugin } from "../plugin";
import { View, type JSX } from "nsh";
import { uiText } from "../../../i18n";

import { swapInline } from "../view-source";

export const githubMarker = "githubReferenceIcon";

const target =
  /^https?:\/\/github\.com\/([a-z\d][a-z\d-]*)\/([a-z\d_.-]+)\/(pull|issues)\/([1-9]\d*)\/?(?:[?#][^\s]*)?$/iu;
export const mayHaveReference = (markdown: string): boolean =>
  /https?:\/\/github\.com\/[\w-]+\/[\w.-]+\/(?:pull|issues)\/\d/iu.test(
    markdown,
  );

/** Only shorten links whose label already identifies this exact target. Leave
 * custom wording, formatting, code and links to other resources untouched. */
function reference(
  node: TextViewInline,
  fill: string,
): TextViewInline[] | undefined {
  if (node.type !== "link" || node.content.length !== 1) {
    return;
  }
  const label = node.content[0];
  if (label.type !== "text") {
    return;
  }
  const match = target.exec(node.url);
  if (!match) {
    return;
  }
  const [, owner, repo, route, number] = match;
  if (repo === "." || repo === "..") {
    return;
  }
  const pull = route.toLowerCase() === "pull";
  const id = `#${number}`;
  const text = label.text.trim().toLowerCase();
  if (
    label.text !== node.url &&
    ![
      id,
      `${repo}${id}`,
      `${owner}/${repo}${id}`,
      `${pull ? "PR" : "Issue"} ${id}`,
    ].some((alias) => alias.toLowerCase() === text)
  ) {
    return;
  }

  // Keep the link itself so keyboard, URL handling and selection stay with TextView.
  return [
    {
      type: "highlight",
      color: fill,
      content: [
        {
          ...node,
          content: [
            {
              type: "custom",
              name: githubMarker,
              attributes: { kind: pull ? "pull" : "issue" },
            },
            { type: "text", text: ` ${owner}/${repo} ${id}` },
          ],
        },
      ],
    },
  ];
}

export function referenceDocument(
  document: TextViewDocument,
  fill: string,
): TextViewDocument {
  return swapInline(document, (node) => reference(node, fill));
}

export function referenceIcon(node: TextViewCustomNode): JSX.Element {
  const pull = node.attributes?.kind === "pull";
  return (
    <View style={{ pointerEvents: "none" }}>
      <Icon
        name={pull ? "gitPullRequest" : "gitIssue"}
        tone="blue"
        size={icon.md}
        accessibilityLabel={uiText(pull ? "githubPullRequest" : "githubIssue")}
      />
    </View>
  );
}

export function githubReferences(): TextPlugin {
  return {
    name: "githubReferences",
    view: {
      shown: (view) => {
        const enabled = (markdown: string): boolean =>
          view.streaming !== true && mayHaveReference(markdown);
        return {
          touches: ({ markdown }) => enabled(markdown),
          document: (doc, source) =>
            source && enabled(source.markdown)
              ? referenceDocument(doc, view.theme.colors.referenceFill)
              : doc,
          renderCustom: { [githubMarker]: referenceIcon },
        };
      },
    },
  };
}
