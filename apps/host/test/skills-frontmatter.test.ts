/**
 * What a `SKILL.md` says of its skill, read without a YAML library: the part of YAML a
 * `SKILL.md` is written in, and what makes a block one this host will not stand behind.
 */
import { describe, expect, it } from "vitest";
import {
  asFolderName,
  type Identity,
  identityOf,
  readFrontMatter,
} from "@yuki/machine-library/skills/frontmatter";

/** What a `SKILL.md` makes of the skill in a folder called `folder`. */
const of = (body: string): Identity | undefined =>
  identityOf(`---\n${body}\n---\n# the rest\n`, "folder");

const named = (name: string, description = ""): Identity => ({
  name,
  description,
  frontmatter: "ok",
});

describe("the front matter of a SKILL.md", () => {
  it("reads a plain scalar, with its comment left out, and one that runs on over indented lines", () => {
    expect(of("name: docx\ndescription: Makes docx files")).toEqual(
      named("docx", "Makes docx files"),
    );
    expect(
      of(
        "name: docx   # what it is called\ndescription: Two words # and a comment",
      ),
    ).toEqual(named("docx", "Two words"));
    expect(
      of("name: docx\ndescription: one line\n  and the next\n  and another"),
    ).toEqual(named("docx", "one line and the next and another"));
    // A colon that is not followed by a space is in the value, not structure.
    expect(of("name: docx\ndescription: handles a:b and a:b=c")).toEqual(
      named("docx", "handles a:b and a:b=c"),
    );
  });

  it("reads a quoted scalar on one line, either way it is quoted", () => {
    expect(of(`name: "docx"\ndescription: 'It''s here: really, a: b'`)).toEqual(
      named("docx", "It's here: really, a: b"),
    );
    expect(
      of(
        `name: 'docx'\ndescription: "Keeps a: b, and an \\"escaped\\" quote, a \\\\ and \\u00e9"`,
      ),
    ).toEqual(named("docx", `Keeps a: b, and an "escaped" quote, a \\ and é`));
    expect(
      of('name: docx\ndescription: "A tab\\tand a newline\\nkept"'),
    ).toEqual(named("docx", "A tab\tand a newline\nkept"));
    expect(of(`name: docx\ndescription: 'as it is' # said`)).toEqual(
      named("docx", "as it is"),
    );
  });

  it("reads a block scalar, literal and folded", () => {
    expect(
      of("name: docx\ndescription: |\n  First line.\n  Second line."),
    ).toEqual(named("docx", "First line.\nSecond line."));
    expect(
      of(
        "name: docx\ndescription: >\n  First line\n  and the next\n\n  A new paragraph.",
      ),
    ).toEqual(named("docx", "First line and the next\nA new paragraph."));
    // Indented past the block's own indentation, as it was written.
    expect(
      of("name: docx\ndescription: |\n  A list:\n    - one\n    - two"),
    ).toEqual(named("docx", "A list:\n  - one\n  - two"));
  });

  it("skips what is nested under a key with no value of its own, and keys it does not look for", () => {
    expect(
      of(
        [
          "metadata:",
          "  author: someone",
          "  compatibility: Requires tools: a, b",
          "  nested:",
          "    deeper:",
          "      still: skipped",
          "allowed-tools: Bash(git status:*), Read",
          "license: MIT",
          "name: docx",
          "description: With metadata above",
        ].join("\n"),
      ),
    ).toEqual(named("docx", "With metadata above"));
    // Comments and blank lines in the block are nothing.
    expect(
      of(
        "# a comment\n\nname: docx\n\n# another\ndescription: Around comments",
      ),
    ).toEqual(named("docx", "Around comments"));
  });

  it("is the block between `---` on the first line and the next `---` line, however the file ends its lines", () => {
    const text = "name: docx\ndescription: From a Windows editor";
    expect(
      identityOf(
        `---\r\n${text.replaceAll("\n", "\r\n")}\r\n---\r\n# rest\r\n`,
        "folder",
      ),
    ).toEqual(named("docx", "From a Windows editor"));
    // With a byte order mark before it, and spaces after the marks.
    expect(identityOf(`﻿---  \n${text}\n--- \t\n# rest`, "folder")).toEqual(
      named("docx", "From a Windows editor"),
    );
    // What follows the block is not read, whatever it holds.
    expect(
      of("name: docx\n---\ndescription: not in the block\nname: other"),
    ).toEqual(named("docx"));
  });

  it("is none to read when the file does not begin with one, which is not a fault", () => {
    for (const text of [
      "# A skill\n",
      "\n---\nname: docx\n---\n",
      "---docx\n",
      "name: docx\n",
    ]) {
      expect(identityOf(text, "my-skill"), text).toEqual(named("my-skill"));
    }
    expect(readFrontMatter("# nothing")).toEqual({
      readable: true,
      name: undefined,
      description: undefined,
    });
  });

  it("is unreadable when the block cannot be read as mappings of scalars, and that costs the name and the description only", () => {
    const unreadable = (text: string): Identity | undefined =>
      identityOf(text, "my-skill");
    const costs = {
      name: "my-skill",
      description: "",
      frontmatter: "unreadable",
    } as const;
    // No closing mark.
    expect(unreadable("---\nname: docx\ndescription: never closed\n")).toEqual(
      costs,
    );
    // A plain value holding a mapping or an empty value.
    expect(unreadable("---\nname: docx\ndescription: a: b\n---\n")).toEqual(
      costs,
    );
    expect(unreadable("---\nname: docx:\n---\n")).toEqual(costs);
    // A flow collection, an anchor, an alias, a tag, a reserved sign: a plain value starting with one.
    for (const sign of [
      "{a: b}",
      "[a, b]",
      "*anchor",
      "&anchor value",
      "!tag value",
      "%directive",
      "@reserved",
      "`reserved",
    ]) {
      expect(
        unreadable(`---\nname: docx\ndescription: ${sign}\n---\n`),
        sign,
      ).toEqual(costs);
    }
    // A list at the margin, and a nested one: not a mapping of scalars.
    expect(unreadable("---\nname: docx\ntags:\n- a\n- b\n---\n")).toEqual(
      costs,
    );
    expect(unreadable("---\nname: docx\ntags: [a, b]\n---\n")).toEqual(costs);
    // A tab where YAML wants spaces, and a line that is no key.
    expect(unreadable("---\nname:\tdocx\n---\n")).toEqual(costs);
    expect(
      unreadable("---\nname: docx\n\tdescription: tabbed in\n---\n"),
    ).toEqual(costs);
    expect(unreadable("---\nname: docx\njust some words\n---\n")).toEqual(
      costs,
    );
    // A block scalar that is not one: more on its line than its indicators.
    expect(
      unreadable("---\nname: docx\ndescription: | not a block\n---\n"),
    ).toEqual(costs);
    // A double-quoted scalar that never closes, or with an escape YAML does not have.
    expect(
      unreadable('---\nname: docx\ndescription: "never closed\n---\n'),
    ).toEqual(costs);
    expect(
      unreadable('---\nname: docx\ndescription: "a \\q escape"\n---\n'),
    ).toEqual(costs);
  });
});

describe("a name as a folder's name", () => {
  it("keeps a letter, a digit, an underscore and a dash, and makes a dash of every other character", () => {
    expect(asFolderName("ABC xyz 012 _-")).toBe("ABC-xyz-012-_-");
    expect(asFolderName(String.raw`a/b\c:d*e?f"g<h>i|j`)).toBe(
      "a-b-c-d-e-f-g-h-i-j",
    );
    expect(asFolderName("résumé")).toBe("r-sum-");
  });

  it("is the front matter's when it can be kept, and the folder's when it cannot or there is none", () => {
    expect(of("name: CTF•密码学")?.name).toBe("folder");
    expect(of("name: 日本語")?.name).toBe("folder");
    expect(of("name: résumé")?.name).toBe("folder");
    expect(of("name: Docx Maker")?.name).toBe("Docx-Maker");
    // Kept is what keeps its letters: a name in a writing a folder's name can hold is used.
    expect(of("name: v2.0")?.name).toBe("v2-0");
    expect(of("description: no name here")?.name).toBe("folder");
    expect(of("name:   ")?.name).toBe("folder");
    // The description is the front matter's whatever becomes of the name.
    expect(of("name: CTF•密码学\ndescription: crypto things")).toEqual(
      named("folder", "crypto things"),
    );
  });
});
