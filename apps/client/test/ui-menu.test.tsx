import { expect, open, test, type LayoutTreeNode } from "nsh/test";
import { expectPresent } from "../../../test/expect-present";
import { icon } from "../src/ui";

function findDeepestByFrame(
  nodes: LayoutTreeNode[],
  target: { x: number; y: number; width: number; height: number },
): LayoutTreeNode | undefined {
  for (const node of nodes) {
    const inside = findDeepestByFrame(node.children, target);
    if (inside !== undefined) {
      return inside;
    }
    if (
      Math.abs(node.frame.x - target.x) <= 0.5 &&
      Math.abs(node.frame.y - target.y) <= 0.5 &&
      Math.abs(node.frame.width - target.width) <= 0.5 &&
      Math.abs(node.frame.height - target.height) <= 0.5
    ) {
      return node;
    }
  }
  return undefined;
}

function countIconWrappers(node: LayoutTreeNode, size: number): number {
  let count = 0;
  for (const child of node.children) {
    if (
      Math.abs(child.frame.width - size) <= 0.5 &&
      Math.abs(child.frame.height - size) <= 0.5
    ) {
      count += 1;
    }
    count += countIconWrappers(child, size);
  }
  return count;
}

test("ActionMenu opens and dispatches ActionItem selection", async () => {
  const app = await open("./fixtures/ui-menu.tsx", {
    width: 600,
    height: 400,
  });
  expect(app.shows("text:chosen:none")).toBe(true);
  await app.press("label:Options");
  await app.waitFor("label:Rename");
  await app.press("label:Rename");
  await app.waitFor("text:chosen:Rename");
});

test("ActionMenu noCaret hides the value caret and leading fallback without emptying icon triggers", async () => {
  const app = await open("./fixtures/ui-menu.tsx", {
    width: 600,
    height: 400,
  });
  const tree = app.layoutTree();

  const triggerNode = (selector: string): LayoutTreeNode => {
    const frame = expectPresent(app.layout(selector));
    return expectPresent(findDeepestByFrame(tree, frame));
  };

  // Value with noCaret renders only the value label, not a trailing down caret.
  const valueNoCaret = triggerNode("label:Value without caret");
  expect(valueNoCaret.children.map((child) => child.type)).toEqual(["text"]);

  // Leading icon with noCaret renders only the leading icon, not an extra trailing "more" icon.
  const leadingNoCaret = triggerNode("label:Leading without caret");
  expect(leadingNoCaret.children.length).toBe(1);
  expect(leadingNoCaret.children[0]?.testID).toBe("leading-sort-icon");

  // An icon-only trigger (even if a caller also passes noCaret) must still draw its icon.
  const iconWithNoCaret = triggerNode("label:Icon with noCaret");
  expect(countIconWrappers(iconWithNoCaret, icon.sm)).toBe(1);

  const defaultMore = triggerNode("label:Default more icon");
  expect(countIconWrappers(defaultMore, icon.sm)).toBe(1);
});
