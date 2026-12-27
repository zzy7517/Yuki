import { type DocNode, DOC_NODES } from "@yuki/client-contracts/composer-doc";

import { mentionLabel } from "@yuki/client-contracts/composer-target";

/*
 * Who a draft addresses, read from its document rather than from the Markdown it is written as
 * (`docs/project-leader.md`): the mention blocks the picker puts in, and the `@names` typed as
 * words, wherever the person is speaking. Not what is quoted, pasted or code: an `@Ada` in a code
 * block, in inline code, in a quote or in a folded paste is text about Ada, not to her.
 *
 * An `@name` that names nobody who can work in the chat is said here rather than dropped: the
 * host would otherwise take a message that names nobody to the Leader, which is not what was
 * asked (`无效点名不能回退到 Leader`).
 */

/** An `@name` in a draft that names nobody who can be addressed in the chat. */
export interface NamelessMention {
  /** What stands after the `@`. */
  label: string;
  /** The agent a mention block still names, when that agent cannot work in the chat any more. */
  id?: string;
}

export interface Addressing {
  /** The agents the draft names, by id, in the order it names them, once each. */
  ids: string[];
  /** The `@names` that name nobody: the message waits until they are fixed or taken out. */
  nameless: NamelessMention[];
}

interface Member {
  id: string;
  name: string;
}

/** What may come before an `@`, and right after a name: as `composer-target` reads a mention. */
const boundary = String.raw`[\s，。！？、,:;!?]`;
/** An `@` and what follows it, up to a space or a punctuation mark. */
const atWord = new RegExp(
  String.raw`(?:^|${boundary})@([^\s，。！？、,:;!?]+)`,
  "gu",
);
/** An `@` that names something starts with a letter, a digit, `_` or `·`: `@@`, `@-` and `@.` are not names. */
const aName = /^[\p{L}\p{N}_·]/u;

const escaped = (text: string): string =>
  text.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);

interface CompiledMember {
  id: string;
  label: string;
  pattern: RegExp;
}

interface CompiledMembers {
  labels: CompiledMember[];
  addressable: ReadonlySet<string>;
}

const compiledByMembers = new WeakMap<readonly Member[], CompiledMembers>();

function compileMembers(members: readonly Member[]): CompiledMembers {
  const cached = compiledByMembers.get(members);
  if (cached) {
    return cached;
  }
  const labels = members
    .map((member) => {
      const label = mentionLabel(member, members);
      return {
        id: member.id,
        label,
        pattern: new RegExp(
          String.raw`(?:^|${boundary})@${escaped(label)}(?=${boundary}|$)`,
          "gu",
        ),
      };
    })
    // The longest first, so `Sam·c0ffee` is read before a `Sam` that is another agent.
    .sort((a, b) => b.label.length - a.label.length);
  const compiled: CompiledMembers = {
    labels,
    addressable: new Set(members.map((member) => member.id)),
  };
  compiledByMembers.set(members, compiled);
  return compiled;
}

/** The marks of a text node, as the editor's document carries them. */
const marksOf = (node: DocNode): string[] =>
  ((node as { marks?: { type?: string }[] }).marks ?? []).map(
    (mark) => mark.type ?? "",
  );

const textOf = (node: DocNode): string =>
  node.type === DOC_NODES.text
    ? (node.text ?? "")
    : (node.content ?? []).map(textOf).join("");

/** A paragraph that is a quote written as its line (`> …`, as a quote is put into plain text). */
const quoteLine = (node: DocNode): boolean => {
  if (node.type !== DOC_NODES.paragraph) {
    return false;
  }
  const first = node.content?.[0];
  if (
    first?.type === DOC_NODES.text &&
    first.text !== undefined &&
    first.text !== "" &&
    first.text.charCodeAt(0) !== 62
  ) {
    return false;
  }
  return /^>(?:\s|$)/u.test(textOf(node));
};

/** One `@name` as it stands in the document. */
interface Named {
  at: number;
  label: string;
  /** The agent it names, when it names one that can be addressed in the chat. */
  id?: string;
  /** The agent a mention block names that cannot be addressed in the chat any more. */
  gone?: string;
}

/**
 * Who a draft names and who it fails to. `members` is everyone `@` can name in the chat; a name
 * typed by hand is matched as the picker shows it (`mentionLabel`: two agents of one name are
 * told apart by the start of their id, so `@Sam` written by hand names neither until one is
 * picked).
 */
export function addressedIn(
  doc: DocNode,
  members: readonly Member[],
): Addressing {
  let compiled: CompiledMembers | undefined;
  const getCompiled = (): CompiledMembers =>
    (compiled ??= compileMembers(members));
  const found: Named[] = [];
  /** Where this node stands in the draft: what puts the names in the order they are written. */
  let at = 0;
  const scan = (text: string, start: number): void => {
    if (!text.includes("@")) {
      return;
    }
    const { labels } = getCompiled();
    const known = new Map<number, string>();
    for (const { id, label, pattern } of labels) {
      pattern.lastIndex = 0;
      for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
        const offset = match.index + match[0].length - 1 - label.length;
        if (!known.has(offset)) {
          known.set(offset, id);
        }
      }
    }
    atWord.lastIndex = 0;
    for (let match = atWord.exec(text); match; match = atWord.exec(text)) {
      const label = match[1] ?? "";
      const offset = match.index + match[0].length - 1 - label.length;
      const id = known.get(offset);
      if (id !== undefined) {
        found.push({ at: start + offset, label, id });
      } else if (aName.test(label)) {
        found.push({ at: start + offset, label });
      }
    }
  };
  const walk = (node: DocNode, quoted: boolean): void => {
    switch (node.type) {
      // Code and a quote are not the person addressing anyone.
      case "codeBlock":
      case "blockquote":
        return;
      case DOC_NODES.mention: {
        if (quoted || marksOf(node).includes("code")) {
          at++;
          return;
        }
        const id = String(node.attrs?.id ?? "");
        const named: Named = {
          at,
          label: String(node.attrs?.label ?? id),
        };
        if (getCompiled().addressable.has(id)) {
          named.id = id;
        } else if (id) {
          named.gone = id;
        }
        found.push(named);
        at++;
        return;
      }
      case DOC_NODES.paste:
      case DOC_NODES.file:
        at++;
        return;
      case DOC_NODES.text: {
        const text = node.text ?? "";
        // Inline code is code too.
        if (!quoted && !marksOf(node).includes("code")) {
          scan(text, at);
        }
        at += text.length;
        return;
      }
      default:
        for (const child of node.content ?? []) {
          walk(child, quoted || quoteLine(child));
        }
    }
  };
  for (const block of doc.content ?? []) {
    walk(block, quoteLine(block));
  }
  found.sort((a, b) => a.at - b.at);
  const ids: string[] = [];
  const nameless: NamelessMention[] = [];
  for (const one of found) {
    if (one.id !== undefined) {
      if (!ids.includes(one.id)) {
        ids.push(one.id);
      }
    } else if (one.gone !== undefined) {
      nameless.push({ label: one.label, id: one.gone });
    } else {
      nameless.push({ label: one.label });
    }
  }
  return { ids, nameless };
}
