import { describe, expect, it } from "vitest";
import {
  checkFileChangeCount,
  checkLayout,
  checkPartPath,
  checkVersionBudget,
  MAX_COMPANIONS,
  MAX_PART_PATH_BYTES,
  MAX_PART_SEGMENT_BYTES,
  MAX_VERSION_BYTES,
  trimIncompleteUtf8,
  trimIncompleteUtf8Length,
  validateLayout,
  validatePartPath,
  validateVersionBudget,
} from "../src/artifacts/layout";

describe("trimIncompleteUtf8", () => {
  it("handles empty buffers and ASCII without trimming", () => {
    const empty = Buffer.alloc(0);
    expect(trimIncompleteUtf8(empty)).toBe(empty);
    expect(trimIncompleteUtf8Length(empty)).toBe(0);

    const ascii = Buffer.from("hello, world!\n");
    expect(trimIncompleteUtf8(ascii)).toBe(ascii);
    expect(trimIncompleteUtf8(ascii).toString("utf8")).toBe("hello, world!\n");
  });

  it("trims partial 2-byte, 3-byte, and 4-byte UTF-8 sequences at every cut offset", () => {
    // 2-byte: é (C3 A9), 3-byte: 中 (E4 B8 AD), 4-byte: 🚀 (F0 9F 9A 80)
    const two = Buffer.from("aé", "utf8"); // 1 + 2 = 3 bytes
    expect(trimIncompleteUtf8(two.subarray(0, 2)).toString("utf8")).toBe("a");
    expect(trimIncompleteUtf8(two).toString("utf8")).toBe("aé");

    const three = Buffer.from("hi中", "utf8"); // 2 + 3 = 5 bytes
    expect(trimIncompleteUtf8(three.subarray(0, 3)).toString("utf8")).toBe(
      "hi",
    );
    expect(trimIncompleteUtf8(three.subarray(0, 4)).toString("utf8")).toBe(
      "hi",
    );
    expect(trimIncompleteUtf8(three).toString("utf8")).toBe("hi中");

    const four = Buffer.from("ok🚀", "utf8"); // 2 + 4 = 6 bytes
    expect(trimIncompleteUtf8(four.subarray(0, 3)).toString("utf8")).toBe("ok");
    expect(trimIncompleteUtf8(four.subarray(0, 4)).toString("utf8")).toBe("ok");
    expect(trimIncompleteUtf8(four.subarray(0, 5)).toString("utf8")).toBe("ok");
    expect(trimIncompleteUtf8(four).toString("utf8")).toBe("ok🚀");

    // Incomplete codepoint at offset 0 trims to empty buffer.
    const leadingThree = Buffer.from("中", "utf8");
    expect(trimIncompleteUtf8(leadingThree.subarray(0, 1)).length).toBe(0);
    expect(trimIncompleteUtf8(leadingThree.subarray(0, 2)).length).toBe(0);
    expect(trimIncompleteUtf8(leadingThree).toString("utf8")).toBe("中");
  });

  it("never emits U+FFFD and preserves maximal valid UTF-8 prefix across all cuts of mixed text", () => {
    const sample = "Aé中🚀Bß界🎉";
    const full = Buffer.from(sample, "utf8");
    for (let cut = 0; cut <= full.length; cut += 1) {
      const sliced = full.subarray(0, cut);
      const trimmed = trimIncompleteUtf8(sliced);
      const decoded = trimmed.toString("utf8");
      expect(decoded.includes("\uFFFD")).toBe(false);
      expect(sample.startsWith(decoded)).toBe(true);
      expect(cut - trimmed.length).toBeLessThanOrEqual(3);
      expect(cut - trimmed.length).toBeGreaterThanOrEqual(0);
      // If bytes were trimmed, the raw cut must have been mid-codepoint (producing U+FFFD).
      if (trimmed.length < cut) {
        expect(sliced.toString("utf8").includes("\uFFFD")).toBe(true);
      }
    }
  });

  it("preserves orphan continuation bytes, invalid lead bytes >= 0xF8, and over-continued tails unchanged", () => {
    for (const hex of [
      "80",
      "808080",
      "6180",
      "F8",
      "FF",
      "61F880",
      "F080808080",
    ]) {
      const buf = Buffer.from(hex, "hex");
      expect(trimIncompleteUtf8Length(buf)).toBe(buf.length);
      expect(trimIncompleteUtf8(buf)).toBe(buf);
    }
  });
});

describe("checkPartPath and validatePartPath", () => {
  it("accepts safe relative portable paths up to byte boundaries", () => {
    const exactSegment = "a".repeat(MAX_PART_SEGMENT_BYTES);
    const exactPath = `${"a".repeat(255)}/${"b".repeat(254)}/c`; // 255 + 1 + 254 + 1 + 1 = 512 bytes
    expect(Buffer.byteLength(exactPath)).toBe(MAX_PART_PATH_BYTES);

    for (const path of [
      "index.html",
      "src/app.tsx",
      "data/v1.0/chart-2.json",
      "a/b/c/font.woff2",
      "_api2/data.json",
      "artifacts/readme.md",
      "console.js",
      "com0.txt",
      "con1.txt",
      "目录/报告.json",
      exactSegment,
      exactPath,
    ]) {
      expect(checkPartPath(path)).toBeNull();
      expect(() => {
        validatePartPath(path);
      }).not.toThrow();
    }
  });

  it("rejects empty, non-string, oversized UTF-8, forbidden chars, reserved prefixes, and Windows device names", () => {
    const overSegmentAscii = "a".repeat(MAX_PART_SEGMENT_BYTES + 1);
    // 86 CJK chars = 258 UTF-8 bytes (> 255) even though JS string length is 86
    const overSegmentMultibyte = "中".repeat(86);
    const overPathAscii = `${"a".repeat(255)}/${"b".repeat(255)}/c`; // 513 bytes
    expect(Buffer.byteLength(overPathAscii)).toBe(MAX_PART_PATH_BYTES + 1);
    // 171 CJK chars + 2 slashes = 515 UTF-8 bytes
    const overPathMultibyte = `${"中".repeat(85)}/${"中".repeat(85)}/中`;

    for (const bad of [
      "",
      null,
      123,
      "/leading",
      "trailing/",
      "a//b",
      ".",
      "..",
      "../escape",
      "a/../b",
      ".hidden",
      "a/.env",
      "a/trailing.",
      " leading.js",
      "trailing.js ",
      "a/ space.js",
      "\u00A0nbsp.js",
      "bad\u0000null",
      "bad\u001Fctrl",
      "bad\u007Fdel",
      "bad\u009Fc1",
      "a<b",
      "a>b",
      "C:/etc",
      'a"b',
      String.raw`a\b`,
      "a|b",
      "a?b",
      "a*b",
      "a#hash",
      "a%2fb",
      "lone\uD800surrogate",
      "_api",
      "_api/key",
      "_API/key",
      "_blob",
      "_blob/secret",
      "_libs/react.js",
      "artifacts/_libs/a.js",
      "artifacts/_blob/id",
      "a/_libs/x",
      "A/_BLOB/x",
      "con",
      "CON.txt",
      "prn",
      "aux.html",
      "nul.js",
      "com1",
      "COM9.js",
      "com¹",
      "com².txt",
      "com³",
      "lpt1.css",
      "lpt9",
      "lpt¹",
      "lpt²",
      "lpt³",
      "dir/con.txt",
      overSegmentAscii,
      overSegmentMultibyte,
      overPathAscii,
      overPathMultibyte,
    ]) {
      expect(checkPartPath(bad)).toBe("invalid_part_path");
      expect(() => {
        validatePartPath(bad);
      }).toThrow(/safe relative artifact path/u);
    }
  });
});

describe("checkLayout and validateLayout", () => {
  it("accepts valid layouts up to the 255 companion boundary", () => {
    const maxFiles = Array.from({ length: MAX_COMPANIONS }, (_, index) => ({
      path: `parts/file-${String(index)}.js`,
    }));
    expect(checkLayout("index.html", [])).toBeNull();
    expect(checkLayout("index.html", maxFiles)).toBeNull();
    expect(() => {
      validateLayout("index.html", maxFiles);
    }).not.toThrow();
  });

  it("rejects more than 255 companions", () => {
    const tooMany = Array.from({ length: MAX_COMPANIONS + 1 }, (_, index) => ({
      path: `f${String(index)}.js`,
    }));
    expect(checkLayout("index.html", tooMany)).toBe("too_many_companions");
    expect(() => {
      validateLayout("index.html", tooMany);
    }).toThrow(/at most 255 companion files/u);
  });

  it("rejects duplicate paths across exact, case-insensitive, and Unicode NFC/NFD collisions", () => {
    // Exact duplicate
    expect(
      checkLayout("index.html", [{ path: "src/a.js" }, { path: "src/a.js" }]),
    ).toBe("conflicting_paths");
    // Case-insensitive duplicate
    expect(
      checkLayout("index.html", [
        { path: "src/App.js" },
        { path: "src/app.js" },
      ]),
    ).toBe("conflicting_paths");
    // Unicode NFC vs NFD duplicate
    expect(
      checkLayout("index.html", [
        { path: "caf\u00E9.js" },
        { path: "cafe\u0301.js" },
      ]),
    ).toBe("conflicting_paths");
    // Combined case + NFC/NFD collision
    expect(
      checkLayout("index.html", [
        { path: "CAF\u00C9.js" },
        { path: "cafe\u0301.js" },
      ]),
    ).toBe("conflicting_paths");
  });

  it("rejects entry collisions and file-vs-folder conflicts in both directions", () => {
    // Companion colliding with entry (case-insensitive & NFC/NFD)
    expect(checkLayout("index.html", [{ path: "INDEX.HTML" }])).toBe(
      "conflicting_paths",
    );
    expect(checkLayout("caf\u00E9.html", [{ path: "cafe\u0301.html" }])).toBe(
      "conflicting_paths",
    );

    // Companion treating entry as a folder
    expect(checkLayout("app", [{ path: "app/main.js" }])).toBe(
      "file_as_folder",
    );
    expect(() => {
      validateLayout("app", [{ path: "app/main.js" }]);
    }).toThrow(/a file cannot be a folder/u);

    // Entry inside a folder whose name matches a companion file
    expect(checkLayout("dir/index.html", [{ path: "dir" }])).toBe(
      "conflicting_paths",
    );

    // Companion file before folder vs folder before file (case-insensitive)
    expect(
      checkLayout("index.html", [{ path: "Foo" }, { path: "foo/bar.js" }]),
    ).toBe("file_as_folder");
    expect(
      checkLayout("index.html", [{ path: "Foo/bar.js" }, { path: "foo" }]),
    ).toBe("conflicting_paths");
    expect(
      checkLayout("index.html", [{ path: "a/b/c" }, { path: "a/b/c/d.js" }]),
    ).toBe("file_as_folder");
    expect(
      checkLayout("index.html", [{ path: "a/b/c/d.js" }, { path: "a/b" }]),
    ).toBe("conflicting_paths");
  });

  it("rejects invalid companion paths before collision checks", () => {
    expect(checkLayout("index.html", [{ path: "_api/secret" }])).toBe(
      "invalid_part_path",
    );
    expect(() => {
      validateLayout("index.html", [{ path: "../escape.js" }]);
    }).toThrow(/safe relative artifact path/u);
  });
});

describe("package budgets", () => {
  it("enforces the 256 file-change limit (entry + 255 companions)", () => {
    expect(checkFileChangeCount(0)).toBe("ok");
    expect(checkFileChangeCount(MAX_COMPANIONS + 1)).toBe("ok");
    expect(checkFileChangeCount(MAX_COMPANIONS + 2)).toBe("too_many_changes");
  });

  it("enforces the 64 MiB total version budget across entry and companions", () => {
    const quarter = MAX_VERSION_BYTES / 4;
    expect(
      checkVersionBudget(quarter, [
        { size: quarter },
        { size: quarter },
        { size: quarter },
      ]),
    ).toBe("ok");
    expect(
      checkVersionBudget(quarter, [
        { size: quarter },
        { size: quarter },
        { size: quarter + 1 },
      ]),
    ).toBe("budget_exceeded");
    expect(checkVersionBudget(MAX_VERSION_BYTES + 1, [])).toBe(
      "budget_exceeded",
    );
    expect(() => {
      validateVersionBudget(MAX_VERSION_BYTES, [{ size: 1 }]);
    }).toThrow(/package exceeds 64 MiB/u);
  });
});
