/*
 * Pure unit & golden-fixture tests for OpenSSH argument lexing (`@yuki/native`
 * `splitSshArguments`), directive parsing, token expansion, and `ssh -G` parsing
 * (`ssh/config.ts`). Runs completely headless without filesystem, OS, process.env,
 * or OpenSSH I/O.
 */
import { splitSshArguments } from "@yuki/native";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { describe, expect, it } from "vitest";
import {
  compareCodePoints,
  expandEnvironmentVariables,
  expandIdentityFileTokens,
  expandIncludeTokens,
  hasGlobPattern,
  normalizeSshConfigAlias,
  parseConfigDirective,
  parseIncludeDirective,
  parseScalarConfigValue,
  parseSshConfig,
  parseSshGOutputPure,
  pathApiFor,
  resolveIncludePatternPath,
  resolveSshConfigHomePath,
  type ConfigWorld,
} from "../src/ssh/config";

const DOLLAR = "$";
const envRef = (name: string): string => `${DOLLAR}{${name}}`;

const WORLD: ConfigWorld = {
  home: "/home/alice",
  username: "alice",
  hostname: "workstation.corp.example",
  uid: "1001",
};

describe("splitSshArguments open-ssh vs quoted-include semantics", () => {
  it("preserves exact divergence on backslash escapes inside double quotes", () => {
    // Windows Include path with spaces and backslashes:
    // quoted-include ONLY unescapes \" so backslashes survive;
    // open-ssh treats \ inside quotes as a general escape character.
    const winInclude = String.raw`"C:\Users\alice\my config\*"`;
    expect(splitSshArguments(winInclude, "quoted-include")).toEqual([
      String.raw`C:\Users\alice\my config\*`,
    ]);
    expect(splitSshArguments(winInclude, "open-ssh")).toEqual([
      "C:Usersalicemy config*",
    ]);

    // Escaped double quote inside quotes works in BOTH.
    const escapedQuote = String.raw`"a\"b" plain`;
    expect(splitSshArguments(escapedQuote, "open-ssh")).toEqual([
      'a"b',
      "plain",
    ]);
    expect(splitSshArguments(escapedQuote, "quoted-include")).toEqual([
      'a"b',
      "plain",
    ]);

    // Double backslash before quote:
    // open-ssh: \\ -> literal \, then " closes quote -> token is `foo\`, next is `bar`.
    // quoted-include: first \ is literal, second \" is escaped quote (stays inside quotes!) -> `foo\" bar`.
    const doubleSlashQuote = String.raw`"foo\\" bar`;
    expect(splitSshArguments(doubleSlashQuote, "open-ssh")).toEqual([
      "foo\\",
      "bar",
    ]);
    expect(splitSshArguments(doubleSlashQuote, "quoted-include")).toEqual([
      String.raw`foo\" bar`,
    ]);

    // Trailing backslash inside unclosed quotes:
    // open-ssh swallows the trailing escape; quoted-include keeps it literal.
    expect(splitSshArguments('"abc\\', "open-ssh")).toEqual(["abc"]);
    expect(splitSshArguments('"abc\\', "quoted-include")).toEqual(["abc\\"]);
  });

  it("handles unquoted backslashes, inline comments, empty quotes, and whitespace identically", () => {
    // Outside double quotes, backslash is literal in both lexers.
    expect(splitSshArguments(String.raw`a\b c\ d`, "open-ssh")).toEqual([
      String.raw`a\b`,
      "c\\",
      "d",
    ]);
    expect(splitSshArguments(String.raw`a\b c\ d`, "quoted-include")).toEqual([
      String.raw`a\b`,
      "c\\",
      "d",
    ]);

    // Inline comments stop scanning outside quotes, but `#` inside quotes is preserved.
    expect(
      splitSshArguments('lab "has # hash" nas # ignored tail', "open-ssh"),
    ).toEqual(["lab", "has # hash", "nas"]);
    expect(
      splitSshArguments(
        'conf.d/* "dir #1/cfg" # trailing comment',
        "quoted-include",
      ),
    ).toEqual(["conf.d/*", "dir #1/cfg"]);

    // Empty quotes do not emit empty tokens; adjacent quoted segments concatenate.
    expect(splitSshArguments('""   "a""b"   \t c', "open-ssh")).toEqual([
      "ab",
      "c",
    ]);
    expect(splitSshArguments('""   "a""b"   \t c', "quoted-include")).toEqual([
      "ab",
      "c",
    ]);
  });
});

describe("OpenSSH config directives, aliases, and Include parsing", () => {
  it("parses space-delimited and equals-delimited directives and scalar values", () => {
    expect(parseConfigDirective("HostName = 10.0.0.1")).toEqual({
      key: "hostname",
      rawValue: "10.0.0.1",
    });
    expect(parseConfigDirective("Port=2222")).toEqual({
      key: "port",
      rawValue: "2222",
    });
    expect(parseConfigDirective("User   alice  ")).toEqual({
      key: "user",
      rawValue: "alice",
    });
    expect(parseConfigDirective("LonelyToken")).toBeNull();
    expect(parseConfigDirective("HostName foo\nbar")).toBeNull();
    expect(parseConfigDirective("HostName foo\rbar")).toBeNull();
    expect(parseConfigDirective("HostName foo\u2028bar")).toBeNull();
    expect(parseConfigDirective("HostName foo\u2029bar")).toBeNull();
    expect(parseIncludeDirective("Include conf.d/*\nsecond")).toBeNull();

    expect(parseScalarConfigValue('"10.0.0.1" # primary')).toBe("10.0.0.1");
    expect(parseScalarConfigValue("  # only comment")).toBe("");
    expect(parseScalarConfigValue("first second")).toBe("first");
  });

  it("parses Include directives using quoted-include mode", () => {
    expect(
      parseIncludeDirective(
        String.raw`  Include conf.d/* "C:\Users\alice\ssh conf\*" # local`,
      ),
    ).toEqual(["conf.d/*", String.raw`C:\Users\alice\ssh conf\*`]);
    expect(parseIncludeDirective("include=extra.conf")).toEqual(["extra.conf"]);
    expect(parseIncludeDirective("Include # nothing here")).toBeNull();
    expect(parseIncludeDirective("# Include commented.conf")).toBeNull();
    expect(parseIncludeDirective("Host not-an-include")).toBeNull();
  });

  it("parses concrete aliases, skips wildcards/negations/Match, applies first-wins vs IdentityFile last-wins, and preserves ProxyCommand", () => {
    const config = [
      "# top comment",
      "Host lab nas *.example ?bad !negated",
      '  HostName "10.1.2.3" # inline comment',
      "  HostName 10.9.9.9",
      "  Port=2222",
      "  Port 2200",
      "  User alice",
      "  User bob",
      "  IdentityFile ~/.ssh/id_first",
      '  IdentityFile "~/.ssh/id_second"',
      '  ProxyCommand ssh -W "%h:%p" bastion # keep hash',
      "  ProxyCommand ignored-second",
      "  ProxyJump jump-one",
      "  ProxyJump jump-two",
      "Match host *",
      "  HostName matched.example",
      "  User matched-user",
      "Host after-match",
      "  Port 0",
      "  HostName after.example\r",
      "Host bad-port",
      "  Port notanumber",
    ].join("\n");

    expect(parseSshConfig(config, "/home/alice", posix)).toEqual([
      {
        host: "lab",
        hostname: "10.1.2.3",
        port: 2222,
        user: "alice",
        identityFile: "/home/alice/.ssh/id_second",
        proxyCommand: 'ssh -W "%h:%p" bastion # keep hash',
        proxyJump: "jump-one",
      },
      {
        host: "nas",
        hostname: "10.1.2.3",
        port: 2222,
        user: "alice",
        identityFile: "/home/alice/.ssh/id_second",
        proxyCommand: 'ssh -W "%h:%p" bastion # keep hash',
        proxyJump: "jump-one",
      },
      {
        host: "after-match",
        port: 22,
        hostname: "after.example",
      },
      {
        host: "bad-port",
        port: 22,
      },
    ]);
  });

  it("normalizes aliases and expands home paths on POSIX and Win32", () => {
    expect(normalizeSshConfigAlias("  DevBox-01 ")).toBe("devbox-01");
    expect(normalizeSshConfigAlias("")).toBe("");
    expect(normalizeSshConfigAlias(null)).toBe("");
    expect(normalizeSshConfigAlias(undefined)).toBe("");

    expect(resolveSshConfigHomePath("~", "/home/alice", posix)).toBe(
      "/home/alice",
    );
    expect(
      resolveSshConfigHomePath(
        String.raw`~/.ssh//keys\id_ed25519`,
        "/home/alice",
        posix,
      ),
    ).toBe("/home/alice/.ssh/keys/id_ed25519");
    expect(
      resolveSshConfigHomePath(
        String.raw`~\.ssh\id_ed25519`,
        String.raw`C:\Users\alice`,
        win32,
      ),
    ).toBe(String.raw`C:\Users\alice\.ssh\id_ed25519`);
    expect(resolveSshConfigHomePath("/abs/key", "/home/alice", posix)).toBe(
      "/abs/key",
    );
  });
});

describe("Include environment, tokens, and path resolution", () => {
  it("expands environment variables in a single pass and rejects unset variables", () => {
    const env = new Map<string, string>([
      ["SSH_DIR", "/etc/ssh"],
      ["LITERAL", envRef("SSH_DIR")],
    ]);
    const lookup = (name: string): string | undefined => env.get(name);

    expect(
      expandEnvironmentVariables(`${envRef("SSH_DIR")}/conf.d/*`, lookup),
    ).toBe("/etc/ssh/conf.d/*");
    // Single pass: replacement value is never re-expanded.
    expect(expandEnvironmentVariables(`${envRef("LITERAL")}/a`, lookup)).toBe(
      `${envRef("SSH_DIR")}/a`,
    );
    // Unset variable returns null so OpenSSH-incompatible Include is skipped.
    expect(
      expandEnvironmentVariables(`${envRef("MISSING")}/a`, lookup),
    ).toBeNull();
    // Empty braces or unclosed brace are left literal.
    expect(expandEnvironmentVariables(`${envRef("")}/a`, lookup)).toBe(
      `${envRef("")}/a`,
    );
    expect(expandEnvironmentVariables(`${DOLLAR}{UNCLOSED`, lookup)).toBe(
      `${DOLLAR}{UNCLOSED`,
    );
  });

  it("expands static Include tokens and rejects target-dependent tokens or missing uid", () => {
    expect(expandIncludeTokens("%d/.ssh/%u/%i/%l/%L/%%.conf", WORLD)).toBe(
      "/home/alice/.ssh/alice/1001/workstation.corp.example/workstation/%.conf",
    );
    // Unknown tokens and trailing `%` stay literal.
    expect(expandIncludeTokens("conf/%z/end%", WORLD)).toBe("conf/%z/end%");
    // Target-dependent tokens return null.
    for (const token of ["%h", "%n", "%p", "%r", "%j", "%k", "%C"]) {
      expect(expandIncludeTokens(`conf.d/${token}.conf`, WORLD)).toBeNull();
    }
    // Missing uid causes `%i` to return null.
    expect(
      expandIncludeTokens("%i.conf", {
        home: "/home/alice",
        username: "alice",
        hostname: "box",
      }),
    ).toBeNull();
  });

  it("resolves Include paths, detects globs, picks pathApi, and sorts bytewise", () => {
    expect(
      resolveIncludePatternPath("~", "/home/alice", "/home/alice/.ssh", posix),
    ).toBe("/home/alice");
    expect(
      resolveIncludePatternPath(
        "~/extra/*",
        "/home/alice",
        "/home/alice/.ssh",
        posix,
      ),
    ).toBe("/home/alice/extra/*");
    expect(
      resolveIncludePatternPath(
        "conf.d/*.conf",
        "/home/alice",
        "/home/alice/.ssh",
        posix,
      ),
    ).toBe("/home/alice/.ssh/conf.d/*.conf");
    expect(
      resolveIncludePatternPath(
        "/etc/ssh/conf.d/*",
        "/home/alice",
        "/home/alice/.ssh",
        posix,
      ),
    ).toBe("/etc/ssh/conf.d/*");

    expect(hasGlobPattern("conf.d/*")).toBe(true);
    expect(hasGlobPattern("conf.d/host?.conf")).toBe(true);
    expect(hasGlobPattern("conf.d/[ab].conf")).toBe(true);
    expect(hasGlobPattern("conf.d/exact.conf")).toBe(false);

    expect(pathApiFor("/home/alice/.ssh/config")).toBe(posix);
    expect(pathApiFor(String.raw`C:\Users\alice\.ssh\config`)).toBe(win32);
    expect(pathApiFor(String.raw`\\server\share\config`)).toBe(win32);

    expect(["b", "B", "a", "A"].toSorted(compareCodePoints)).toEqual([
      "A",
      "B",
      "a",
      "b",
    ]);
  });
});

describe("pure ssh -G parsing and IdentityFile token expansion", () => {
  it("parses ssh -G output, skips NUL lines, expands late tokens in one pass, and normalizes strictness", () => {
    const env = new Map<string, string>([
      ["KEY_ROOT", "/vault/keys"],
      ["TRICKY", "%u"],
    ]);
    const lookupEnv = (name: string): string | undefined => env.get(name);
    const stdout = [
      "identityfile %d/.ssh/%h_%p_%r_%n_%u_%i_%L_%%.key",
      `identityfile ${envRef("KEY_ROOT")}/%l.pem`,
      `identityfile ${envRef("TRICKY")}/no-rescan.pem`,
      `identityfile ${envRef("UNSET_VAR")}/raw.pem`,
      "identityfile %C/unknown-token.pem",
      "identityfile none",
      "identityfile ~/.ssh/id_plain",
      "host devbox-alias",
      "hostname 10.20.30.40",
      "port 2222",
      "user deploy",
      "proxycommand none",
      "proxyjump bastion.example",
      "userknownhostsfile ~/.ssh/known_hosts   /etc/ssh/kh2",
      "stricthostkeychecking true",
      "hostname \u0000poisoned.example",
      "malformed-line-without-space",
    ].join("\n");

    const parsed = parseSshGOutputPure(stdout, WORLD, {
      lookupEnv,
      pathApi: posix,
    });
    expect(parsed).toEqual({
      hostname: "10.20.30.40",
      user: "deploy",
      port: 2222,
      identityFiles: [
        "/home/alice/.ssh/10.20.30.40_2222_deploy_devbox-alias_alice_1001_workstation_%.key",
        "/vault/keys/workstation.corp.example.pem",
        "%u/no-rescan.pem",
        `${envRef("UNSET_VAR")}/raw.pem`,
        "%C/unknown-token.pem",
        "/home/alice/.ssh/id_plain",
      ],
      proxyCommand: "",
      proxyJump: "bastion.example",
      knownHostsFiles: ["~/.ssh/known_hosts", "/etc/ssh/kh2"],
      strictHostKeyChecking: "yes",
    });
  });

  it("distinguishes absent vs none userknownhostsfile and all stricthostkeychecking values", () => {
    expect(parseSshGOutputPure("hostname a\n", WORLD)).toMatchObject({
      knownHostsFiles: null,
      strictHostKeyChecking: "ask",
      port: 22,
    });
    expect(
      parseSshGOutputPure(
        "hostname a\nuserknownhostsfile none\nstricthostkeychecking false\n",
        WORLD,
      ),
    ).toMatchObject({
      knownHostsFiles: [],
      strictHostKeyChecking: "no",
    });
    expect(
      parseSshGOutputPure("hostname a\nstricthostkeychecking off\n", WORLD)
        .strictHostKeyChecking,
    ).toBe("no");
    expect(
      parseSshGOutputPure(
        "hostname a\nstricthostkeychecking accept-new\n",
        WORLD,
      ).strictHostKeyChecking,
    ).toBe("accept-new");
    expect(
      Number.isNaN(parseSshGOutputPure("hostname a\nport abc\n", WORLD).port),
    ).toBe(true);
  });

  it("uses fallbackHome for %d only when world.home is empty", () => {
    const emptyHomeWorld: ConfigWorld = {
      home: "",
      username: "alice",
      hostname: "host.local",
    };
    expect(
      expandIdentityFileTokens(
        "%d/id_ed25519",
        new Map(),
        emptyHomeWorld,
        () => undefined,
        () => "/fallback/home",
      ),
    ).toBe("/fallback/home/id_ed25519");
  });

  it("handles large ssh -G overflow (>6144 units), proxy reset to none, absent port token, and Windows quotes", () => {
    const padding = Array.from(
      { length: 220 },
      (_, i) => `sendenv EXTRA_VAR_${String(i)}_${"x".repeat(24)}`,
    ).join("\n");
    const stdout = [
      padding,
      "identityfile %p/unset-port.pem",
      "proxycommand ssh bastion",
      "proxycommand none",
      "proxyjump jump1",
      "proxyjump none",
      "hostname 10.9.8.7",
      "user ops",
      "userknownhostsfile   ",
      "stricthostkeychecking yes",
      "stricthostkeychecking bogus",
    ].join("\n");
    const parsed = parseSshGOutputPure(stdout, WORLD, { pathApi: posix });
    expect(parsed).toEqual({
      hostname: "10.9.8.7",
      user: "ops",
      port: 22,
      identityFiles: ["%p/unset-port.pem"],
      proxyCommand: "",
      proxyJump: "",
      knownHostsFiles: [],
      strictHostKeyChecking: "ask",
    });

    // Windows Include quoting + Host block edge cases (empty value, wildcard-only block, surrogate pairs).
    expect(
      parseSshConfig(
        [
          "Host *",
          "  User wildcard-ignored",
          'Host "🚀-box" plain',
          "  HostName =",
          String.raw`  IdentityFile "C:\Users\alice\my key"`,
          "Host next",
          "  Port -1",
        ].join("\n"),
        String.raw`C:\Users\alice`,
        win32,
      ),
    ).toEqual([
      {
        host: "🚀-box",
        hostname: "",
        identityFile: "C:Usersalicemy key",
      },
      {
        host: "plain",
        hostname: "",
        identityFile: "C:Usersalicemy key",
      },
      {
        host: "next",
        port: -1,
      },
    ]);
  });

  const sshBin = "/usr/bin/ssh";
  it.runIf(existsSync(sshBin))(
    "parses real isolated OpenSSH `ssh -F <temp> -G <alias>` output without touching ~/.ssh or ~/.yuki",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "yuki-ssh-g-real-"));
      try {
        const cfgPath = join(dir, "config");
        const khA = join(dir, "kh_a");
        const khB = join(dir, "kh_b");
        const keyPath = join(dir, "id_isolated_demo");
        writeFileSync(
          cfgPath,
          [
            "Host isolated-devbox",
            "  HostName 192.0.2.42",
            "  Port 2229",
            "  User testuser",
            `  IdentityFile ${keyPath}`,
            "  StrictHostKeyChecking accept-new",
            `  UserKnownHostsFile ${khA} ${khB}`,
            "",
          ].join("\n"),
        );
        const stdout = execFileSync(
          sshBin,
          ["-F", cfgPath, "-G", "isolated-devbox"],
          {
            encoding: "utf8",
            env: { HOME: dir, PATH: process.env.PATH ?? "/usr/bin:/bin" },
          },
        );
        const parsed = parseSshGOutputPure(stdout, {
          home: dir,
          username: "testuser",
          hostname: "localhost",
          uid: "1000",
        });
        expect(parsed.hostname).toBe("192.0.2.42");
        expect(parsed.port).toBe(2229);
        expect(parsed.user).toBe("testuser");
        expect(parsed.strictHostKeyChecking).toBe("accept-new");
        expect(parsed.knownHostsFiles).toEqual([khA, khB]);
        expect(parsed.identityFiles).toContain(keyPath);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
