import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  bootstrapExitKind,
  desktopHostLauncherCommand,
  desktopHostLauncherPath,
  desktopHostLauncherURL,
  fileURLToPath,
} from "../src/host-launcher";

describe("desktop host launcher", () => {
  it("finds the launcher around the packaged nsh bundle", () => {
    expect(
      desktopHostLauncherURL(
        "macos",
        "file:///Applications/Yuki.app/Contents/Resources/nsh/bundle.nshc",
      ).pathname,
    ).toBe("/Applications/Yuki.app/Contents/Resources/nsh/yuki-bootstrap");
    expect(
      desktopHostLauncherURL("linux", "file:///opt/Yuki/nsh/bundle.nshc")
        .pathname,
    ).toBe("/opt/Yuki/nsh/yuki-bootstrap");
    expect(
      desktopHostLauncherURL("windows", "file:///E:/Apps/Yuki/nsh/bundle.nshc")
        .pathname,
    ).toBe("/E:/Apps/Yuki/yuki-bootstrap.exe");
  });

  it("turns Windows file URLs into executable paths", () => {
    expect(
      desktopHostLauncherPath(
        "windows",
        "file:///C:/Program%20Files/Yuki/nsh/bundle.nshc",
      ),
    ).toBe(String.raw`C:\Program Files\Yuki\yuki-bootstrap.exe`);
  });

  it("decodes non-ASCII install directories on every desktop", () => {
    expect(
      desktopHostLauncherPath(
        "macos",
        "file:///Users/me/%E5%BA%94%E7%94%A8/Yuki.app/Contents/Resources/nsh/bundle.nshc",
      ),
    ).toBe("/Users/me/应用/Yuki.app/Contents/Resources/nsh/yuki-bootstrap");
    expect(
      desktopHostLauncherPath(
        "windows",
        "file:///C:/Users/%E5%BA%94%E7%94%A8/Yuki/nsh/bundle.nshc",
      ),
    ).toBe(String.raw`C:\Users\应用\Yuki\yuki-bootstrap.exe`);
  });

  it("keeps UNC shares on Windows", () => {
    expect(
      fileURLToPath(
        new URL("file://server/share/Yuki/nsh/bundle.nshc"),
        "windows",
      ),
    ).toBe(String.raw`\\server\share\Yuki\nsh\bundle.nshc`);
  });

  it("does not claim a launcher in a page or development source URL", () => {
    expect(
      desktopHostLauncherPath("linux", "https://example.com/bundle.nshc"),
    ).toBeUndefined();
    expect(desktopHostLauncherPath("web", "file:///tmp/bundle.nshc")).toBe(
      undefined,
    );
  });

  it("uses the exact commands NSH can grant on each desktop", () => {
    expect(
      desktopHostLauncherCommand(
        "windows",
        String.raw`C:\Apps\R&D (test)\yuki-bootstrap.exe`,
        "1.2.3",
      ),
    ).toEqual({
      command: "cmd.exe",
      args: [
        "/d",
        "/c",
        "call",
        String.raw`C:\Apps\R&D (test)\yuki-bootstrap.exe`,
        "1.2.3",
      ],
    });
    expect(
      desktopHostLauncherCommand(
        "macos",
        "/Applications/Yuki.app/Contents/Resources/nsh/yuki-bootstrap",
        "1.2.3",
      ),
    ).toEqual({
      command: "env",
      args: [
        "/Applications/Yuki.app/Contents/Resources/nsh/yuki-bootstrap",
        "1.2.3",
      ],
    });
    expect(desktopHostLauncherCommand("web", "/tmp/launcher", "1.2.3")).toBe(
      undefined,
    );
  });

  it("recognizes a launcher that could not be started", () => {
    expect(bootstrapExitKind("macos", 127)).toBe("missing");
    expect(bootstrapExitKind("linux", 127)).toBe("missing");
    expect(bootstrapExitKind("windows", 1)).toBe("missing");
    expect(bootstrapExitKind("windows", 42)).toBe("start");
    expect(bootstrapExitKind("linux", 1)).toBe("start");
  });

  it("keeps the process capability in step with the commands it uses", () => {
    const manifest = JSON.parse(
      readFileSync(
        new URL("../../../apps/client/nsh.json", import.meta.url),
        "utf8",
      ),
    ) as {
      schemes: string[];
      capabilities: { process: { execute: string[]; env: string[] } };
    };
    const granted = manifest.capabilities.process.execute;
    expect([...granted].sort()).toEqual(["cmd.exe", "env"].sort());
    expect(manifest.schemes).toEqual(["yuki"]);
    expect(manifest.capabilities.process.env).toContain("YUKI_HOST_ORIGIN");
    expect(manifest.capabilities.process.env).not.toContain("ETA_HOST_ORIGIN");
  });
});
