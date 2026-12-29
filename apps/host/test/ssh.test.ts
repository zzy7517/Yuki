/*
 * SSH hosts (`ssh/hosts.ts`, `ssh/run.ts`, `ssh/config.ts`, `ssh/failure.ts`,
 * `ssh/askpass.ts`, `ssh/knownhosts.ts`, `ssh/connection.ts`, after orca), with a fake `ssh` for
 * the program: it writes down the arguments it is given, runs the remote command with this
 * machine's `sh` in a yard that stands for the host (so the scripts are run as they are written,
 * fence and quoting included), and fails, asks for a word, brings a master up and drops it as a
 * plan tells it to. The repositories on the "host" are real git, in a temporary directory; the
 * user's own `~/.ssh` is never read: the host is given a config directory of the test's own.
 *
 * The calls go through a real client on the host's WebSocket (`world.ts`), so what is asserted
 * of a slow connection is asserted of the pipe: which calls wait for it, and what a call that
 * waited writes when it comes back. What the real `ssh` does with the arguments, and the real
 * askpass, is `ssh.lab.test.ts`'s, on a server of the test's own.
 */
import {
  sqlText,
  rowOf,
  sqlNumber,
  sqlNullableText,
} from "@yuki/host-core/store";
import { expectPresent } from "../../../test/expect-present";
import type {
  PlaceCapabilities,
  PlaceListing,
  PlaceResolved,
  ProjectResults,
  SshConfigHostResolved,
  SshFailureKind,
  SshHostResults,
  SshHostView,
  TaskResults,
} from "@yuki/client-contracts";
import type { WireError } from "@yuki/client-transport";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { remoteKey } from "../src/projects";
import { configArgs, sshArgs } from "../src/ssh/run";
import { reads } from "./sentence";
import { escapeRegExp, FAILURES, FENCE, usual, yard } from "./sshyard";
import { refused, until, CLAUDE, registryOf, World } from "./world";

/** The user's config, as a test writes it where the host reads it. */
const CONFIG = `
# the user's own
Include conf.d/*
Host lab nas
  HostName 127.0.0.1
  User lab
  Port 2222
  IdentityFile ~/.ssh/id_lab
Host *.example
  User wildcard
Host !excluded concrete-b
  User someone
Match host "x*"
  User matched
Host after-match
  HostName after.example
`;

/** A config whose aliases all reach one computer, port and user: one way in, under many names. */
const ONE_WAY = `
Host box1 box2 far spare spare2 spare3 spare4 spare5
  HostName 10.9.9.9
  Port 2200
  User lab
`;

/** The route the fake `ssh -G` answers, for an alias; the tokens are as ssh prints them, unexpanded. */
const ROUTE = {
  same: "hostname 10.9.9.9\nport 2200\nuser lab\nproxycommand nc %h %p\n",
  eachItsOwn: "hostname {alias}.example\nport 22\nuser lab\n",
  byJump: "hostname 10.9.9.9\nport 2200\nuser lab\nproxyjump gateway\n",
  /** A token in the proxy that only ssh can expand: the route is not known. */
  unknown: "hostname 10.9.9.9\nport 2200\nuser lab\nproxycommand nc %C\n",
} as const;

/** A key file that is there and is nobody's to read: that it is there is all the host may know of it. */
function keyFile(): { path: string; drop: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "yuki-ssh-key-"));
  const path = join(dir, "id_lab");
  writeFileSync(path, "-----BEGIN OPENSSH PRIVATE KEY-----\nSECRET\n");
  chmodSync(path, 0o000);
  return {
    path,
    drop: () => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("adding an SSH host", () => {
  it("takes what a person types, and refuses what is not a host, a port or an identity file", async () => {
    const { world, home, add, close } = await yard();
    try {
      const typed = await add({ host: "lab@box.example:2222" });
      expect(typed.existed).toBe(false);
      expect(typed.host).toMatchObject({
        host: "box.example",
        port: 2222,
        username: "lab",
        identityFile: "",
        proxyCommand: "",
        jumpHost: "",
        configHost: null,
        source: "manual",
        name: "lab@box.example",
        lastTest: null,
        home: null,
        os: null,
      });
      // It is a machine of its own, and not this one.
      const primary = world.client.state().targets.machines?.sections.list as
        | { id: string }[]
        | undefined;
      expect(typed.host.machineId).not.toBe(primary?.[0]?.id);
      expect(
        world.host.store.readOne(
          rowOf({ kind: sqlText }),
          "SELECT kind FROM machine WHERE id = ?",
          typed.host.machineId,
        ),
      ).toEqual({ kind: "ssh" });

      // An alias with a port beside it, `ssh://…`, and an address in brackets.
      expect(await add({ host: "nas:2200", name: "NAS" })).toMatchObject({
        existed: false,
        host: { host: "nas", port: 2200, username: "", name: "NAS" },
      });
      expect(await add({ host: "ssh://ada@far.example:2022/" })).toMatchObject({
        existed: false,
        host: {
          host: "far.example",
          port: 2022,
          username: "ada",
          name: "ada@far.example",
        },
      });
      expect(
        await add({ host: "[2001:db8::1]", username: "root" }),
      ).toMatchObject({
        host: {
          host: "2001:db8::1",
          port: 22,
          username: "root",
          name: "root@2001:db8::1",
        },
      });
      expect(world.sshHosts()).toHaveLength(4);
      // Adding connects to nothing.
      expect(world.sshHosts().every((one) => one.lastTest === null)).toBe(true);
      expect(
        world.host.store.readValue(
          sqlNumber,
          "SELECT COUNT(*) FROM machine WHERE kind = 'ssh'",
        ),
      ).toBe(4);

      await refused(add({ host: "   " }), "host_required");
      await refused(add({ host: "a b" }), "host_invalid");
      await refused(add({ host: "-oProxyCommand=anything" }), "host_invalid");
      await refused(add({ host: "box:99999" }), "port_invalid");
      await refused(add({ host: "box:abc" }), "port_invalid");
      await refused(add({ host: "box", port: 0 }), "port_invalid");
      await refused(add({ host: "box", port: 70_000 }), "port_invalid");
      await refused(
        add({ host: "box", username: "two words" }),
        "host_invalid",
      );
      await refused(
        add({ host: "box", identityFile: "id_ed25519" }),
        "identity_invalid",
      );
      await refused(
        add({ host: "box", identityFile: join(home, "no-such-key") }),
        "identity_missing",
      );
      // None of those left a host behind.
      expect(world.sshHosts()).toHaveLength(4);
    } finally {
      await close();
    }
  });

  it("looks an identity file up and never reads it", async () => {
    const key = keyFile();
    const { lab, test, ssh, close } = await yard();
    try {
      const { host } = await lab({ identityFile: key.path });
      expect(host.identityFile).toBe(key.path);
      expect((await test(host.id)).host.lastTest).toMatchObject({ ok: true });
      // What ssh is given is the path.
      expect(ssh.connections()[0]).toContain(key.path);
    } finally {
      await close();
      key.drop();
    }
  });

  it("is one host for one computer, port and user, however it is spelled", async () => {
    const { world, add, close } = await yard();
    try {
      const first = await add({
        host: "Box.Example",
        port: 2222,
        username: "Lab",
        name: "The box",
      });
      expect(first.existed).toBe(false);
      expect(
        await add({ host: "box.example", port: 2222, username: "lab" }),
      ).toMatchObject({
        existed: true,
        host: { id: first.host.id, name: "The box" },
      });
      // Another port or another user is another host.
      expect(
        (await add({ host: "box.example", port: 2223, username: "lab" }))
          .existed,
      ).toBe(false);
      expect(
        (await add({ host: "box.example", port: 2222, username: "root" }))
          .existed,
      ).toBe(false);
      expect(world.sshHosts()).toHaveLength(3);
      expect(
        world.host.store.readValue(
          sqlNumber,
          "SELECT COUNT(*) FROM machine WHERE kind = 'ssh'",
        ),
      ).toBe(3);
    } finally {
      await close();
    }
  });

  it("refuses a control character in the user, the jump host or the proxy command, and a proxy command beside a jump host", async () => {
    const { world, add, close } = await yard();
    /** The host's own sentence, for a call that is refused. */
    const why = (call: Promise<unknown>): Promise<string> =>
      call.then(
        () => "",
        (error: WireError) => error.message,
      );
    try {
      const { host } = await add({ host: "box", proxyCommand: "nc %h %p" });
      // Each goes to ssh as one argument: a control character is never meant, and a newline
      // in a proxy command would be another command. Refused here, not by ssh when it is run.
      for (const fields of [
        { username: "lab\u0000" },
        { username: "la\tb" },
        { username: "lab\u001b[31m" },
        { username: "lab\u007f" },
        { jumpHost: "jump\nhost" },
        { jumpHost: "jump\u0000" },
        { proxyCommand: "nc %h %p\nrm -rf /" },
        { proxyCommand: "nc %h %p\u0000" },
        { proxyCommand: "nc %h %p\u001b" },
      ]) {
        await refused(add({ host: "box2", ...fields }), "host_invalid");
        expect(
          reads(await why(add({ host: "box2", ...fields }))),
          JSON.stringify(fields),
        ).toBe(true);
      }
      // Each field in its own words.
      expect(await why(add({ host: "box2", username: "lab\u0000" }))).toBe(
        "the user name has no space or control character in it",
      );
      expect(await why(add({ host: "box2", jumpHost: "jump\nhost" }))).toBe(
        "the jump host has no space or control character in it",
      );
      expect(await why(add({ host: "box2", proxyCommand: "nc\u0000" }))).toBe(
        "the proxy command has no control character in it",
      );
      // A host described by hand is given both by ssh, and ssh takes one way in: given both, it
      // refuses, or silently drops the proxy command.
      for (const call of [
        add({
          host: "box2",
          proxyCommand: "nc %h %p",
          jumpHost: "jump@bastion",
        }),
        world.call("sshHosts", "update", {
          hostId: host.id,
          jumpHost: "jump@bastion",
        }),
      ]) {
        await refused(call, "host_invalid");
      }
      expect(
        await why(
          world.call("sshHosts", "update", {
            hostId: host.id,
            jumpHost: "jump@bastion",
          }),
        ),
      ).toBe(
        "a host is reached through a jump host or through a proxy command, not both",
      );
      // One of the two is a way in.
      await world.call("sshHosts", "update", {
        hostId: host.id,
        proxyCommand: "",
        jumpHost: "jump@bastion",
      });
      expect(world.sshHosts()[0]).toMatchObject({
        proxyCommand: "",
        jumpHost: "jump@bastion",
      });
      expect(world.sshHosts()).toHaveLength(1);
    } finally {
      await close();
    }

    // A host imported from the config keeps what its block says of the way in, both at once
    // too: it is dialed by its alias, and ssh reads the config itself.
    const both = await yard({
      config:
        "Host bothways\n  HostName 10.9.9.9\n  ProxyCommand nc %h %p\n  ProxyJump gateway\n",
    });
    try {
      const { world } = both;
      const { hosts } = await world.call<SshHostResults["importConfig"]>(
        "sshHosts",
        "importConfig",
        { aliases: ["bothways"] },
      );
      const id = expectPresent(hosts[0]).id;
      expect(hosts[0]).toMatchObject({
        proxyCommand: "nc %h %p",
        jumpHost: "gateway",
        source: "ssh-config",
      });
      // Renamed, it stays as the alias describes it, and is saved as the form sends it.
      expect(
        await world.call<SshHostResults["update"]>("sshHosts", "update", {
          hostId: id,
          name: "Both ways",
          host: expectPresent(hosts[0]).host,
          port: expectPresent(hosts[0]).port,
          username: expectPresent(hosts[0]).username,
          identityFile: expectPresent(hosts[0]).identityFile,
          proxyCommand: expectPresent(hosts[0]).proxyCommand,
          jumpHost: expectPresent(hosts[0]).jumpHost,
        }),
      ).toMatchObject({ host: { name: "Both ways", source: "ssh-config" } });
      // Reached another way, it becomes a host described by hand: one way in then.
      await refused(
        world.call("sshHosts", "update", { hostId: id, port: 2200 }),
        "host_invalid",
      );
      expect(
        await world.call<SshHostResults["update"]>("sshHosts", "update", {
          hostId: id,
          port: 2200,
          proxyCommand: "",
        }),
      ).toMatchObject({
        host: {
          port: 2200,
          proxyCommand: "",
          jumpHost: "gateway",
          source: "manual",
        },
      });
    } finally {
      await both.close();
    }
  });

  it("lets a host brought from the config be renamed though its key is not on this machine", async () => {
    const { world, userHome, close } = await yard({ config: CONFIG });
    try {
      const { hosts } = await world.call<SshHostResults["importConfig"]>(
        "sshHosts",
        "importConfig",
        { aliases: ["lab"] },
      );
      const host = expectPresent(hosts[0]);
      // A config shared among computers may name a key this one does not have.
      expect(host).toMatchObject({
        source: "ssh-config",
        identityFile: join(userHome, ".ssh", "id_lab"),
      });
      expect(existsSync(host.identityFile)).toBe(false);
      await refused(
        world.call("sshHosts", "add", {
          host: "lab",
          port: 2222,
          username: "lab",
          identityFile: host.identityFile,
        }),
        "identity_missing",
      );
      // The form sends every field as it has them, with the new name: the key is not looked for.
      const renamed = await world.call<SshHostResults["update"]>(
        "sshHosts",
        "update",
        {
          hostId: host.id,
          name: "The lab",
          host: host.host,
          port: host.port,
          username: host.username,
          identityFile: host.identityFile,
          proxyCommand: host.proxyCommand,
          jumpHost: host.jumpHost,
        },
      );
      expect(renamed.host).toMatchObject({
        name: "The lab",
        source: "ssh-config",
        identityFile: host.identityFile,
        lastTest: null,
      });
      // Spaces around the path, as a person may leave them, are the same key.
      expect(
        (
          await world.call<SshHostResults["update"]>("sshHosts", "update", {
            hostId: host.id,
            identityFile: `  ${host.identityFile}  `,
          })
        ).host.identityFile,
      ).toBe(host.identityFile);
      // A key that is not there is refused when it is the change; one that is, is taken.
      await refused(
        world.call("sshHosts", "update", {
          hostId: host.id,
          identityFile: join(userHome, ".ssh", "id_another"),
        }),
        "identity_missing",
      );
      const key = keyFile();
      try {
        expect(
          await world.call<SshHostResults["update"]>("sshHosts", "update", {
            hostId: host.id,
            identityFile: key.path,
          }),
        ).toMatchObject({ host: { identityFile: key.path } });
      } finally {
        key.drop();
      }
    } finally {
      await close();
    }
  });
});

describe("the user's ssh config", () => {
  it("lists its concrete aliases, following Includes and stopping at a Match, and says which are added", async () => {
    const { world, add, ssh, userHome, close } = await yard({ config: CONFIG });
    try {
      const listed = await world.call<SshHostResults["configHosts"]>(
        "sshHosts",
        "configHosts",
        {},
      );
      expect(listed.configPath).toBe(join(ssh.configDir, "config"));
      // In the file's order, an `Include` where it stands.
      expect(listed.hosts).toEqual([
        {
          alias: "included",
          hostname: "inc.example",
          port: 2200,
          username: "",
          alreadyAdded: false,
        },
        {
          alias: "lab",
          hostname: "127.0.0.1",
          port: 2222,
          username: "lab",
          identityFile: join(userHome, ".ssh", "id_lab"),
          alreadyAdded: false,
        },
        {
          alias: "nas",
          hostname: "127.0.0.1",
          port: 2222,
          username: "lab",
          identityFile: join(userHome, ".ssh", "id_lab"),
          alreadyAdded: false,
        },
        {
          alias: "concrete-b",
          hostname: "concrete-b",
          port: 22,
          username: "someone",
          alreadyAdded: false,
        },
        {
          alias: "after-match",
          hostname: "after.example",
          port: 22,
          username: "",
          alreadyAdded: false,
        },
      ]);
      // A host added for an alias, by hand and in any case, is that alias, added; and it is
      // said to be of the config.
      await add({ host: "LAB", port: 2222, username: "lab" });
      expect(world.sshHosts()[0]).toMatchObject({
        host: "LAB",
        configHost: "LAB",
        source: "manual",
      });
      const again = await world.call<SshHostResults["configHosts"]>(
        "sshHosts",
        "configHosts",
        {},
      );
      expect(again.hosts.map((one) => [one.alias, one.alreadyAdded])).toEqual([
        ["included", false],
        ["lab", true],
        ["nas", false],
        ["concrete-b", false],
        ["after-match", false],
      ]);
    } finally {
      await close();
    }
    // With no config there is nothing to list.
    const bare = await yard();
    try {
      writeFileSync(join(bare.ssh.configDir, "config"), "");
      expect(await bare.world.call("sshHosts", "configHosts", {})).toEqual({
        hosts: [],
        configPath: join(bare.ssh.configDir, "config"),
      });
      expect((await bare.lab()).host.configHost).toBeNull();
    } finally {
      await bare.close();
    }
  });

  it("fills a form from `ssh -G`, and only for an alias the config names", async () => {
    const { world, ssh, close } = await yard({ config: CONFIG });
    try {
      ssh.plan({
        config:
          "user lab\nhostname 127.0.0.1\nport 2222\nidentityfile ~/.ssh/id_lab\nidentityfile ~/.ssh/id_rsa\nproxyjump none\nproxycommand none\nidentitiesonly yes\n",
      });
      const resolved = await world.call<SshConfigHostResolved>(
        "sshHosts",
        "resolveConfigHost",
        { alias: "NAS" },
      );
      // The alias as the config spells it; `~` is the home the config is under.
      expect(resolved).toEqual({
        alias: "nas",
        hostname: "127.0.0.1",
        port: 2222,
        username: "lab",
        identityFiles: [
          join(ssh.configDir, "..", ".ssh", "id_lab"),
          join(ssh.configDir, "..", ".ssh", "id_rsa"),
        ],
        proxyCommand: "",
        jumpHost: "",
      });
      // What the program was given: the test's arguments first, then `-G`, then the alias.
      expect(ssh.calls()[0]).toEqual([
        "-F",
        join(ssh.configDir, "config"),
        "-G",
        "--",
        "nas",
      ]);
      await refused(
        world.call("sshHosts", "resolveConfigHost", { alias: "nope" }),
        "unknown_alias",
      );
      ssh.plan({ configError: "config: line 3: Bad configuration option\n" });
      await refused(
        world.call("sshHosts", "resolveConfigHost", { alias: "lab" }),
        "config_unresolved",
      );
    } finally {
      await close();
    }
  });

  it("imports aliases as the config describes them, and does not connect to them", async () => {
    const { world, ssh, userHome, close } = await yard({ config: CONFIG });
    try {
      const imported = await world.call<SshHostResults["importConfig"]>(
        "sshHosts",
        "importConfig",
        { aliases: ["nas", "included"] },
      );
      expect(imported.added).toBe(2);
      expect(imported.existed).toBe(0);
      expect(imported.hosts).toMatchObject([
        {
          host: "nas",
          configHost: "nas",
          source: "ssh-config",
          name: "lab@nas",
          port: 2222,
          username: "lab",
          identityFile: join(userHome, ".ssh", "id_lab"),
          lastTest: null,
        },
        {
          host: "included",
          configHost: "included",
          source: "ssh-config",
          name: "included",
          port: 2200,
          username: "",
          identityFile: "",
        },
      ]);
      const again = await world.call<SshHostResults["importConfig"]>(
        "sshHosts",
        "importConfig",
        { aliases: ["nas", "lab"] },
      );
      expect(again).toMatchObject({ added: 1, existed: 1 });
      expect(again.hosts.map((one) => one.host)).toEqual(["nas", "lab"]);
      await refused(
        world.call("sshHosts", "importConfig", { aliases: ["lab", "nope"] }),
        "unknown_alias",
      );
      expect(ssh.connections()).toEqual([]);
      expect(world.sshHosts()).toHaveLength(3);
    } finally {
      await close();
    }
  });

  it("keeps a forgotten config alias visible to the picker without re-adding it on sync; re-adding restores it", async () => {
    const { world, add, close } = await yard({ config: CONFIG });
    try {
      const first = await world.call<SshHostResults["importConfig"]>(
        "sshHosts",
        "importConfig",
        { aliases: ["nas"] },
      );
      expect(first.added).toBe(1);
      await world.call("sshHosts", "remove", {
        hostId: expectPresent(first.hosts[0]).id,
      });
      expect(world.sshHosts()).toEqual([]);
      // The config still names the alias: it remains listed (so the picker can re-fill it),
      // marked as previously removed so sync does not silently add it back.
      const listed = await world.call<SshHostResults["configHosts"]>(
        "sshHosts",
        "configHosts",
        {},
      );
      expect(listed.hosts.map((one) => one.alias)).toEqual([
        "included",
        "lab",
        "nas",
        "concrete-b",
        "after-match",
      ]);
      expect(listed.hosts.find((one) => one.alias === "nas")).toMatchObject({
        alias: "nas",
        alreadyAdded: false,
        previouslyRemoved: true,
      });
      expect(
        listed.hosts.find((one) => one.alias === "lab")?.previouslyRemoved,
      ).toBeUndefined();
      // Named to an import all the same, it is passed over: nothing is added for it, and the
      // rest of the import is as it would be.
      const again = await world.call<SshHostResults["importConfig"]>(
        "sshHosts",
        "importConfig",
        { aliases: ["nas", "included"] },
      );
      expect(again).toMatchObject({ added: 1, existed: 0 });
      expect(again.hosts.map((one) => one.host)).toEqual(["included"]);
      expect(world.sshHosts()).toHaveLength(1);
      // Added again (e.g. via Fill from ~/.ssh/config…): the same host comes back, and the alias
      // is already added with previouslyRemoved cleared.
      const back = await add({ host: "nas", port: 2222, username: "lab" });
      expect(back).toMatchObject({
        existed: false,
        host: { id: expectPresent(first.hosts[0]).id },
      });
      const last = await world.call<SshHostResults["configHosts"]>(
        "sshHosts",
        "configHosts",
        {},
      );
      expect(last.hosts.find((one) => one.alias === "nas")).toMatchObject({
        alreadyAdded: true,
      });
      expect(
        last.hosts.find((one) => one.alias === "nas")?.previouslyRemoved,
      ).toBeUndefined();

      // Even if re-added on a different port/user (creating a new row while the old row remains
      // removed_at IS NOT NULL), the alias is reported as alreadyAdded without previouslyRemoved.
      await world.call("sshHosts", "remove", {
        hostId: expectPresent(first.hosts[0]).id,
      });
      await add({ host: "nas", port: 2223, username: "lab" });
      const readdedDifferentPort = await world.call<
        SshHostResults["configHosts"]
      >("sshHosts", "configHosts", {});
      expect(
        readdedDifferentPort.hosts.find((one) => one.alias === "nas"),
      ).toMatchObject({
        alreadyAdded: true,
      });
      expect(
        readdedDifferentPort.hosts.find((one) => one.alias === "nas")
          ?.previouslyRemoved,
      ).toBeUndefined();
    } finally {
      await close();
    }
  });

  it("refuses the whole import when an alias is not in the config, before anything is added or asked of ssh", async () => {
    const { world, ssh, close } = await yard({ config: ONE_WAY });
    try {
      ssh.plan({ config: ROUTE.same, configSleep: 300 });
      await expect(
        world.call("sshHosts", "importConfig", {
          aliases: ["box1", "box2", "nope", "far"],
        }),
      ).rejects.toMatchObject({
        problem: { code: "unknown_alias", params: { alias: "nope" } },
      });
      // Not `ssh -G` was run, and no host is there: one import is all of it or none, and the
      // aliases the config does name are not added without the one it does not.
      expect(ssh.calls()).toEqual([]);
      expect(world.sshHosts()).toEqual([]);
      // The same aliases, all of them named by the config, are imported.
      expect(
        await world.call("sshHosts", "importConfig", {
          aliases: ["box1", "box2", "far"],
        }),
      ).toMatchObject({ added: 1, existed: 2 });
    } finally {
      await close();
    }
  });

  it("imports an alias a host is already, by that alias, as that host, without asking ssh", async () => {
    const { world, ssh, add, close } = await yard({ config: CONFIG });
    try {
      // Typed by hand as the alias, as a form may take it: the port and the user as typed, not
      // as the config says of the alias.
      const { host } = await add({ host: "nas" });
      expect(host).toMatchObject({
        host: "nas",
        port: 22,
        username: "",
        configHost: "nas",
        source: "manual",
      });
      // By its route the alias would be another host (`ssh -G` says where the config sends it);
      // by its name it is the host there is, and ssh is asked nothing.
      ssh.plan({ config: "hostname 127.0.0.1\nport 2222\nuser lab\n" });
      expect(
        await world.call("sshHosts", "importConfig", { aliases: ["NAS"] }),
      ).toMatchObject({ added: 0, existed: 1, hosts: [{ id: host.id }] });
      expect(ssh.calls()).toEqual([]);
      expect(world.sshHosts()).toHaveLength(1);
    } finally {
      await close();
    }
  });

  it("ends an import within its time when `ssh -G` does not answer, adding each alias as the alias says", async () => {
    const many = Array.from({ length: 6 }, (_, at) => `a${at + 1}`);
    const { world, ssh, close } = await yard({
      config: `Host ${many.join(" ")}\n  HostName 10.9.9.9\n`,
      resolveMs: 300,
    });
    try {
      // `ssh -G` does not answer: as a config's `Match exec` waiting on something would keep it.
      ssh.plan({ configSleep: 3000 });
      const started = Date.now();
      expect(
        await world.call("sshHosts", "importConfig", { aliases: many }),
      ).toMatchObject({ added: many.length, existed: 0 });
      const took = Date.now() - started;
      // Within the time the asking has together: not a round of it for every four aliases.
      expect(took).toBeGreaterThanOrEqual(280);
      expect(took).toBeLessThan(1500);
      // No route was read, so each alias is a host of its own, as the alias says.
      expect(world.sshHosts().map((one) => one.host)).toEqual(many);
      // Four were asked at once, no more.
      expect(ssh.calls().length).toBe(4);
    } finally {
      await close();
    }
  }, 15_000);

  it("imports two aliases that are one way in as one host, by where `ssh -G` says they connect", async () => {
    const imported = (world: World, aliases: string[]) =>
      world.call<SshHostResults["importConfig"]>("sshHosts", "importConfig", {
        aliases,
      });
    const { world, ssh, close } = await yard({ config: ONE_WAY });
    try {
      ssh.plan({ config: ROUTE.same });
      expect(await imported(world, ["box1", "box2", "far"])).toMatchObject({
        added: 1,
        existed: 2,
        // The host the first alias made, for each of them.
        hosts: [{ host: "box1" }, { host: "box1" }, { host: "box1" }],
      });
      expect(world.sshHosts().map((one) => one.host)).toEqual(["box1"]);
      // Each alias was asked of ssh by `ssh -G`, with the test's arguments first.
      expect(
        ssh
          .calls()
          .map((at) => at.at(-1))
          .sort(),
      ).toEqual(["box1", "box2", "far"]);
      expect(expectPresent(ssh.calls()[0]).slice(0, 3)).toEqual([
        "-F",
        join(ssh.configDir, "config"),
        "-G",
      ]);
      // A host there is already, brought from the config by its alias: an alias with its route is that host.
      expect(await imported(world, ["spare"])).toMatchObject({
        added: 0,
        existed: 1,
        hosts: [{ host: "box1", configHost: "box1" }],
      });
      // Another way in is another host: each alias by its own name here.
      ssh.plan({ config: ROUTE.eachItsOwn });
      expect(await imported(world, ["spare2", "spare3"])).toMatchObject({
        added: 2,
        existed: 0,
        hosts: [{ host: "spare2" }, { host: "spare3" }],
      });
      expect(world.sshHosts()).toHaveLength(3);
      // The route of the host there is, is read for what it is: each by a jump host of its own, none of these is.
      ssh.plan({
        config: "hostname 10.9.9.9\nport 2200\nuser lab\nproxyjump {alias}\n",
      });
      expect(await imported(world, ["spare4"])).toMatchObject({
        added: 1,
        hosts: [{ host: "spare4" }],
      });
    } finally {
      await close();
    }

    // A host described by hand is read by what its record says, which is what ssh is given.
    const byHand = await yard({ config: ONE_WAY });
    try {
      const { world, ssh, add } = byHand;
      // The same computer, port and user is one host, so the other way in is to another computer.
      const netcat = await add({
        host: "10.9.9.9",
        port: 2200,
        username: "lab",
        proxyCommand: "nc %h %p",
      });
      const corkscrew = await add({
        host: "10.9.9.8",
        port: 2200,
        username: "lab",
        proxyCommand: "corkscrew proxy 8080",
      });
      // The tokens in the proxy are expanded as ssh does, so the same command is the same route.
      ssh.plan({ config: ROUTE.same });
      expect(await imported(world, ["box1"])).toMatchObject({
        added: 0,
        existed: 1,
        hosts: [{ id: netcat.host.id, source: "manual" }],
      });
      ssh.plan({
        config:
          "hostname 10.9.9.8\nport 2200\nuser lab\nproxycommand corkscrew proxy 8080\n",
      });
      expect(await imported(world, ["box2"])).toMatchObject({
        added: 0,
        existed: 1,
        hosts: [{ id: corkscrew.host.id, source: "manual" }],
      });
      ssh.plan({ config: ROUTE.byJump });
      expect(await imported(world, ["far"])).toMatchObject({
        added: 1,
        hosts: [{ host: "far", proxyCommand: "", jumpHost: "" }],
      });
    } finally {
      await byHand.close();
    }
  });

  it("falls back to the alias when ssh cannot say what a route is", async () => {
    const imported = (world: World, aliases: string[]) =>
      world.call<SshHostResults["importConfig"]>("sshHosts", "importConfig", {
        aliases,
      });
    // `ssh -G` fails.
    const failing = await yard({ config: ONE_WAY });
    try {
      failing.ssh.plan({
        configError: "config: line 3: Bad configuration option\n",
      });
      expect(await imported(failing.world, ["box1", "box2"])).toMatchObject({
        added: 2,
        existed: 0,
        hosts: [{ host: "box1" }, { host: "box2" }],
      });
    } finally {
      await failing.close();
    }
    // It says nothing of where the alias connects.
    const silent = await yard({ config: ONE_WAY });
    try {
      silent.ssh.plan({ config: "user lab\nport 2200\n" });
      expect(await imported(silent.world, ["box1", "box2"])).toMatchObject({
        added: 2,
      });
    } finally {
      await silent.close();
    }
    // It answers, but with a route that cannot be told from another: a token only ssh expands.
    const unknown = await yard({ config: ONE_WAY });
    try {
      unknown.ssh.plan({ config: ROUTE.unknown });
      expect(await imported(unknown.world, ["box1", "box2"])).toMatchObject({
        added: 2,
        hosts: [{ host: "box1", proxyCommand: "" }, { host: "box2" }],
      });
    } finally {
      await unknown.close();
    }
  });

  it("asks `ssh -G` of at most four aliases at once", async () => {
    const many = Array.from({ length: 12 }, (_, at) => `a${at + 1}`);
    const { world, ssh, close } = await yard({
      config: `Host ${many.join(" ")}\n  HostName 10.9.9.9\n`,
    });
    try {
      ssh.plan({ config: ROUTE.eachItsOwn, configSleep: 150 });
      const started = Date.now();
      expect(
        await world.call<SshHostResults["importConfig"]>(
          "sshHosts",
          "importConfig",
          { aliases: many },
        ),
      ).toMatchObject({ added: 12, existed: 0 });
      // Together, as many as four; twelve of them take three rounds, not twelve.
      expect(ssh.mostAskedAtOnce()).toBeGreaterThan(1);
      expect(ssh.mostAskedAtOnce()).toBeLessThanOrEqual(4);
      expect(Date.now() - started).toBeGreaterThanOrEqual(3 * 150 - 1);
    } finally {
      await close();
    }
  }, 15_000);

  it("says an alias is added when a host there is already is its route, as an import would find it", async () => {
    const listed = (world: World) =>
      world.call<SshHostResults["configHosts"]>("sshHosts", "configHosts", {});
    /** The aliases the picker says are added. */
    const addedOf = async (world: World): Promise<string[]> =>
      (await listed(world)).hosts
        .filter((one) => one.alreadyAdded)
        .map((one) => one.alias);
    const every = [
      "box1",
      "box2",
      "far",
      "spare",
      "spare2",
      "spare3",
      "spare4",
      "spare5",
    ];
    const { world, ssh, close } = await yard({ config: ONE_WAY });
    try {
      // With no host there is nothing to compare a route with: ssh is not asked.
      expect(await addedOf(world)).toEqual([]);
      expect(ssh.calls()).toEqual([]);
      ssh.plan({ config: ROUTE.same });
      await world.call("sshHosts", "importConfig", { aliases: ["box1"] });
      const after = ssh.calls().length;
      // Every alias is one way in, and that way is a host already: each is said to be added, by
      // its route (box1 by its alias too), so that none is offered to be imported for nothing.
      expect(await addedOf(world)).toEqual(every);
      // Each alias was asked of ssh once: the one that is a host already is among them.
      expect(
        ssh
          .calls()
          .slice(after)
          .map((at) => at.at(-1))
          .sort(),
      ).toEqual(every);
      // Another way in each: only the alias that is the host is added.
      ssh.plan({ config: ROUTE.eachItsOwn });
      expect(await addedOf(world)).toEqual(["box1"]);
      // `ssh -G` fails: no route is known, and an alias is compared by its name alone.
      ssh.plan({ configError: "config: line 3: Bad configuration option\n" });
      expect(await addedOf(world)).toEqual(["box1"]);
    } finally {
      await close();
    }

    // A host described by hand is read by what its record says, which is what ssh is given for it.
    const byHand = await yard({ config: ONE_WAY });
    try {
      const { world, ssh, add } = byHand;
      await add({
        host: "10.9.9.9",
        port: 2200,
        username: "lab",
        proxyCommand: "nc %h %p",
      });
      ssh.plan({ config: ROUTE.same });
      expect(await addedOf(world)).toEqual(every);
    } finally {
      await byHand.close();
    }
  });

  it("reads the config once for an import, before it asks ssh anything", async () => {
    const { world, ssh, close } = await yard({ config: ONE_WAY });
    try {
      ssh.plan({ config: ROUTE.eachItsOwn, configSleep: 300 });
      const importing = world.call<SshHostResults["importConfig"]>(
        "sshHosts",
        "importConfig",
        { aliases: ["box1", "box2", "far"] },
      );
      // The file changes while ssh is asked: the rest of the call goes by what was read.
      await until(() => ssh.calls().length > 0, "ssh to be asked");
      writeFileSync(join(ssh.configDir, "config"), "");
      expect(await importing).toMatchObject({
        added: 3,
        hosts: [
          { configHost: "box1" },
          { configHost: "box2" },
          { configHost: "far" },
        ],
      });
    } finally {
      await close();
    }
  });

  it("follows an Include to an absolute path, once around a loop, and no further than its limits", async () => {
    const { world, ssh, close } = await yard();
    const { configDir } = ssh;
    const included = join(configDir, "conf.d");
    const aliases = async (): Promise<string[]> =>
      (
        await world.call<SshHostResults["configHosts"]>(
          "sshHosts",
          "configHosts",
          {},
        )
      ).hosts.map((one) => one.alias);
    /** A file of exactly `size` bytes whose last lines are a host. */
    const sized = (name: string, size: number): void => {
      const host = `\nHost ${name}\n  HostName ${name}.example\n`;
      writeFileSync(
        join(included, name),
        `#${"x".repeat(size - host.length - 1)}${host}`,
      );
    };
    try {
      // An absolute path.
      writeFileSync(
        join(included, "abs"),
        "Host abs-included\n  HostName abs.example\n",
      );
      writeFileSync(
        join(configDir, "config"),
        `Include ${join(included, "abs")}\n`,
      );
      expect(await aliases()).toEqual(["abs-included"]);

      // A loop: each file once, and an end (a relative `Include` is from the config's directory).
      writeFileSync(
        join(included, "loop-a"),
        "Include conf.d/loop-b\nHost loop-a-host\n",
      );
      writeFileSync(
        join(included, "loop-b"),
        "Include conf.d/loop-a\nHost loop-b-host\n",
      );
      writeFileSync(join(configDir, "config"), "Include conf.d/loop-*\n");
      expect(await aliases()).toEqual(["loop-b-host", "loop-a-host"]);

      // Not over 1 MiB: a file just under it is read, one just over is not.
      sized("too-big", 1024 * 1024 + 1);
      sized("just-under", 1024 * 1024);
      writeFileSync(
        join(configDir, "config"),
        "Include conf.d/too-big\nInclude conf.d/just-under\n",
      );
      expect(await aliases()).toEqual(["just-under"]);

      // At most 256 files to a pattern, the first by their bytes.
      mkdirSync(join(included, "many"));
      for (let at = 0; at < 300; at += 1) {
        writeFileSync(
          join(included, "many", `h${String(at).padStart(3, "0")}`),
          `Host many${at}\n  HostName m.example\n`,
        );
      }
      writeFileSync(join(configDir, "config"), "Include conf.d/many/*\n");
      const listed = await aliases();
      expect(listed).toHaveLength(256);
      expect(listed[0]).toBe("many0");
      expect(listed.at(-1)).toBe("many255");
    } finally {
      await close();
    }
  });

  it("reads what `ssh -G` prints without trusting its shape", async () => {
    const { world, ssh, close } = await yard({ config: CONFIG });
    const resolve = (alias: string) =>
      world.call<SshConfigHostResolved>("sshHosts", "resolveConfigHost", {
        alias,
      });
    try {
      // Lines with no value, a value with spaces, a port that is not one, a NUL in a field,
      // and Windows' line endings.
      ssh.plan({
        config:
          "hostname\r\nhost name with spaces\nport abc\nuser\nproxycommand \u0000nc\nproxyjump \u0000\nidentityfile \u0000\nhostname h.example\nport 2222\nuser lab\n",
      });
      expect(await resolve("NAS")).toEqual({
        alias: "nas",
        hostname: "h.example",
        port: 2222,
        username: "lab",
        identityFiles: [],
        proxyCommand: "",
        jumpHost: "",
      });
      ssh.plan({ config: "hostname h.example\nport abc\n" });
      expect(await resolve("nas")).toMatchObject({
        hostname: "h.example",
        port: 22,
      });
      ssh.plan({ config: "port 2222\nuser lab\n" });
      await refused(resolve("nas"), "config_unresolved");
      // A field with a NUL in it is not read, but the rest of the answer is.
      ssh.plan({
        config:
          "hostname h.example\nport 2200\nuser \u0000lab\nuser lab\nproxycommand nc \u0000%p\nproxyjump j\n",
      });
      expect(await resolve("nas")).toMatchObject({
        hostname: "h.example",
        port: 2200,
        username: "lab",
        proxyCommand: "",
        jumpHost: "j",
      });
    } finally {
      await close();
    }
  });
});

describe("connecting to a host", () => {
  it("is one ssh per command, asking through the host's helper, taking a key not known and writing no other file", async () => {
    const key = keyFile();
    const { world, lab, test, ssh, close } = await yard();
    try {
      const { host } = await lab({
        identityFile: key.path,
        proxyCommand: "nc %h %p",
      });
      expect((await test(host.id)).host.lastTest).toMatchObject({ ok: true });
      const at = expectPresent(ssh.alone()[0]);
      const own = join(world.dataDir, "ssh");
      // What a test puts first, so that nothing of the user's own is reached.
      expect(at.slice(0, 2)).toEqual(["-F", join(ssh.configDir, "config")]);
      // A word may be asked, through the helper of the host's own and nowhere else: so ssh is
      // not in batch mode, and asks once. The host's key is looked for in the host's own file
      // first and in the user's after it (OpenSSH's default, as `ssh -G` said nothing of it): a
      // key not known is taken and written to the host's own alone, and none of the host's
      // other keys is learned. A connection is shared over a socket of the host's own directory.
      // These connections only read a directory: what the config would add to one is off.
      const said = at.join(" ");
      for (const pair of [
        "-T",
        "-o StrictHostKeyChecking=accept-new",
        "-o UpdateHostKeys=no",
        `-o UserKnownHostsFile=${own}/known_hosts ~/.ssh/known_hosts ~/.ssh/known_hosts2`,
        "-o ConnectTimeout=10",
        "-o ServerAliveInterval=15",
        "-o ServerAliveCountMax=3",
        "-o ClearAllForwardings=yes",
        "-o ForwardAgent=no",
        "-o ForwardX11=no",
        "-o PermitLocalCommand=no",
        "-o NumberOfPasswordPrompts=1",
        "-o ControlMaster=auto",
        "-o ControlPersist=60",
      ]) {
        expect(said).toContain(pair);
      }
      expect(said).not.toContain("BatchMode");
      const socket = at.find((one) => one.startsWith("ControlPath="));
      expect(socket).toMatch(
        new RegExp(`^ControlPath=${escapeRegExp(own)}/[0-9a-f]{16}$`),
      );
      // What the record says of the route, then the destination, then the one command.
      const end = at.indexOf("--");
      expect(at.slice(end - 8, end)).toEqual([
        "-p",
        "2222",
        "-l",
        "lab",
        "-i",
        key.path,
        "-o",
        "ProxyCommand=nc %h %p",
      ]);
      expect(at.slice(end, -1)).toEqual(["--", "lab"]);
      expect(at.at(-1)).toMatch(/^sh -c '/u);
      // What ssh was told of asking: the helper in the host's own directory, forced, a display
      // named for an ssh older than the forcing, and a socket of this one ssh's.
      expect(ssh.told()[0]).toEqual({
        askpass: join(own, "askpass"),
        require: "force",
        display: process.env.DISPLAY ?? ":0",
        socket: expect.stringMatching(
          new RegExp(`^${escapeRegExp(own)}/ask-[0-9a-f]{16}\\.sock$`),
        ),
      });
      // The helper is a two-line wrapper around the node that runs the host, and beside it the
      // helper's own source; the host's `known_hosts` is the user's alone to read. The socket
      // of a command is gone when the command is.
      expect(readFileSync(join(own, "askpass"), "utf8")).toBe(
        `#!/bin/sh\nexec '${process.execPath}' '${join(own, "askpass-helper.mjs")}' "$@"\n`,
      );
      expect(readFileSync(join(own, "askpass-helper.mjs"), "utf8")).toBe(
        readFileSync(
          join(import.meta.dirname, "..", "src", "ssh", "askpass-helper.mjs"),
          "utf8",
        ),
      );
      expect(statSync(join(own, "askpass")).mode & 0o777).toBe(0o700);
      expect(statSync(join(own, "known_hosts")).mode & 0o777).toBe(0o600);
      const promptSocket = expectPresent(ssh.told()[0]?.socket);
      expect(existsSync(promptSocket)).toBe(false);
      // One helper, made once: the next command is told of the same, and of a socket of its own.
      await test(host.id);
      expect(ssh.told()[1]).toMatchObject({ askpass: join(own, "askpass") });
      expect(expectPresent(ssh.told()[1]).socket).not.toBe(
        expectPresent(ssh.told()[0]).socket,
      );
      // A jump host instead, as another way in.
      await world.call("sshHosts", "update", {
        hostId: host.id,
        proxyCommand: "",
        jumpHost: "jump@bastion",
      });
      await test(host.id);
      const jumped = expectPresent(ssh.alone().at(-1));
      expect(
        jumped.slice(jumped.indexOf("--") - 2, jumped.indexOf("--")),
      ).toEqual(["-J", "jump@bastion"]);
      expect(jumped.some((one) => one.startsWith("ProxyCommand="))).toBe(false);
      // What the user's config says of the key is asked of ssh itself, once for a way in, and
      // kept: their files, after the host's own, and their word on a key not known.
      ssh.plan({
        config:
          "hostname 10.9.9.9\nport 2200\nuser lab\nuserknownhostsfile /u/kh /u/kh2\nstricthostkeychecking yes\n",
      });
      const { host: strict } = await lab({ host: "strict.example" });
      expect((await test(strict.id)).host.lastTest).toMatchObject({ ok: true });
      const asked = expectPresent(ssh.alone().at(-1)).join(" ");
      expect(asked).toContain(
        `-o UserKnownHostsFile=${own}/known_hosts /u/kh /u/kh2`,
      );
      expect(asked).toContain("-o StrictHostKeyChecking=yes");
      // `none` is how the user says no file of theirs: the host's own is the one then.
      ssh.plan({
        config:
          "hostname 10.9.9.9\nport 2200\nuser lab\nuserknownhostsfile none\nstricthostkeychecking false\n",
      });
      const { host: lax } = await lab({ host: "lax.example" });
      await test(lax.id);
      const laxSaid = expectPresent(ssh.alone().at(-1)).join(" ");
      expect(laxSaid).toContain(`-o UserKnownHostsFile=${own}/known_hosts `);
      expect(laxSaid).not.toContain("/u/kh");
      expect(laxSaid).toContain("-o StrictHostKeyChecking=no");
      // `ssh -G` failing says nothing: OpenSSH's defaults are read for the user, and a key not
      // known is taken.
      ssh.plan({ configError: "ssh: bad config\n" });
      const { host: unsaid } = await lab({ host: "unsaid.example" });
      await test(unsaid.id);
      const unsaidArgs = expectPresent(ssh.alone().at(-1)).join(" ");
      expect(unsaidArgs).toContain(
        `-o UserKnownHostsFile=${own}/known_hosts ~/.ssh/known_hosts ~/.ssh/known_hosts2`,
      );
      expect(unsaidArgs).toContain("-o StrictHostKeyChecking=accept-new");
    } finally {
      await close();
      key.drop();
    }
  });

  it("does not hold up the calls behind it on the same connection", async () => {
    const { world, lab, ssh, close } = await yard({ runMs: 10_000 });
    try {
      const { host } = await lab();
      ssh.plan({ sleep: 3000 });
      const testing = world.call<SshHostResults["test"]>("sshHosts", "test", {
        hostId: host.id,
      });
      // A call in the connection's order is answered while the connection is still to be made.
      const started = Date.now();
      expect(
        await world.call<TaskResults["list"]>("tasks", "list", {}),
      ).toEqual({ tasks: [] });
      expect(Date.now() - started).toBeLessThan(2500);
      expect((await testing).host.lastTest).toMatchObject({ ok: true });
      expect(ssh.connections()).toHaveLength(1);
    } finally {
      await close();
    }
  }, 15_000);

  it("says of a test only what came of the host it asked, for as long as that is the host", async () => {
    const { world, lab, test, ssh, close } = await yard({ runMs: 10_000 });
    try {
      const { host } = await lab({ name: "The lab" });
      ssh.plan({ sleep: 600 });
      const testing = test(host.id);
      // The connection is under way when the host is changed, as another client's change meets it.
      await until(
        () => ssh.connections().length === 1,
        "the connection to begin",
      );
      await world.call("sshHosts", "update", {
        hostId: host.id,
        host: "lab2",
        port: 2223,
      });
      // The host as it is now, with no last test: what came of the old way in is not said of the new.
      expect(await testing).toMatchObject({
        host: {
          host: "lab2",
          port: 2223,
          lastTest: null,
          home: null,
          os: null,
        },
      });
      expect(world.sshHosts()[0]).toMatchObject({
        host: "lab2",
        lastTest: null,
      });
      expect(
        world.host.store.readOne(
          rowOf({ home: sqlNullableText, os: sqlNullableText }),
          "SELECT home, os FROM machine WHERE id = ?",
          host.machineId,
        ),
      ).toEqual({ home: null, os: null });

      // Forgotten meanwhile: there is no host left to say it of, and nothing is written.
      const { host: other } = await lab({ host: "box.example" });
      const second = test(other.id);
      await until(
        () => ssh.connections().length === 2,
        "the connection to begin",
      );
      await world.call("sshHosts", "remove", { hostId: other.id });
      await refused(second, "unknown_host");
      // Said as a person reads it, with no id in it, and as a page shows it.
      const gone = await second.then(
        () => "",
        (error: WireError) => error.message,
      );
      expect(gone).toBe(
        "that SSH host was forgotten while it was being tested",
      );
      expect(reads(gone)).toBe(true);
      expect(world.sshHosts()).toHaveLength(1);
      expect(
        world.host.store.readOne(
          rowOf({ home: sqlNullableText }),
          "SELECT home FROM machine WHERE id = ?",
          other.machineId,
        ),
      ).toEqual({ home: null });
    } finally {
      await close();
    }
  }, 15_000);

  it("answers a folder asked for again with the same failure at once, and asks again for a test", async () => {
    let at = Date.now();
    const { world, lab, test, ssh, close } = await yard({
      runMs: 250,
      now: () => at,
    });
    /** How a call failed, by its code and the kind of failure ssh's was. */
    const how = (call: Promise<unknown>): Promise<string> =>
      call.then(
        () => "answered",
        (error: WireError) =>
          `${error.problem?.code}:${String(error.problem?.params?.kind)}`,
      );
    try {
      const { host } = await lab();
      const list = (): Promise<PlaceListing> =>
        world.call<PlaceListing>("places", "list", {
          machineId: host.machineId,
        });
      ssh.plan({ sleep: 5000 });
      // The first folder asked for waits the whole time out.
      const started = Date.now();
      expect(await how(list())).toBe("ssh_failed:timeout");
      expect(Date.now() - started).toBeGreaterThanOrEqual(250);
      // Asked again, it is the same failure at once: no second wait.
      const again = Date.now();
      expect(await how(list())).toBe("ssh_failed:timeout");
      expect(Date.now() - again).toBeLessThan(250);
      expect(ssh.connections()).toHaveLength(1);
      // A test is asked for every time, and what it hears is kept for the calls that pass by.
      expect(await test(host.id)).toMatchObject({
        host: { lastTest: { ok: false, failure: { kind: "timeout" } } },
      });
      expect(ssh.connections()).toHaveLength(2);
      expect(await how(list())).toBe("ssh_failed:timeout");
      expect(ssh.connections()).toHaveLength(2);
      // Five seconds over, a folder is asked for again.
      at += 5001;
      expect(await how(list())).toBe("ssh_failed:timeout");
      expect(ssh.connections()).toHaveLength(3);
      // And once the host answered, that is what is kept.
      ssh.plan({});
      expect(await test(host.id)).toMatchObject({
        host: { lastTest: { ok: true } },
      });
      expect(await list()).toMatchObject({ entries: [] });
    } finally {
      await close();
    }
  }, 15_000);

  it("reads what a host says of itself as anyone's: a home that is not a path is no answer", async () => {
    const { lab, test, addProject, ssh, close } = await yard({}, usual);
    try {
      /** What the host says instead of running anything. */
      const says = (text: string) => {
        ssh.plan({ says: `${FENCE}\n${text}` });
      };
      let made = 0;
      /** A host of its own, asked once: what a host said of itself is kept while it is as it is. */
      const asked = async (text: string): Promise<SshHostView> => {
        says(text);
        const { host } = await lab({ host: `box${made++}.example` });
        return (await test(host.id)).host;
      };
      for (const text of [
        "home=relative/path\nos=linux\n",
        "home=~\n",
        "home=\n",
        `home=/${"a".repeat(4096)}\n`,
        "home=/home/lab\u0007\n",
        "home=/home/lab\t\n",
        "os=linux\n",
      ]) {
        expect(await asked(text), text).toMatchObject({
          home: null,
          lastTest: {
            ok: false,
            failure: {
              kind: "other",
              text: "The host answered, but not with where its home directory is.",
            },
          },
        });
      }
      // A system that is not a name was not said; one that is, is kept lower-cased.
      expect(
        await asked("home=/home/lab\nos=GNU/Linux\ngit=no\n"),
      ).toMatchObject({ lastTest: { ok: true }, home: "/home/lab", os: null });
      expect(await asked("home=/home/lab\nos=Darwin\n")).toMatchObject({
        os: "darwin",
      });
      expect(
        await asked(`home=/home/lab\nos=${"x".repeat(33)}\n`),
      ).toMatchObject({
        os: null,
      });

      // The root the host's git names is read the same way: what is not a path is the directory asked for.
      const { host } = await lab({ host: "git.example" });
      says("home=/home/lab\nos=linux\ngit=yes\n");
      await test(host.id);
      for (const [root, typed] of [
        ["relative", "~/srv/site"],
        ["/x\u001b[0m", "~/my docs"],
      ] as const) {
        says(`root=${root}\nrepo=yes\n`);
        expect(await addProject(host.machineId, typed), root).toMatchObject({
          existed: false,
          project: { path: join("/home/lab", typed.slice(2)), git: true },
        });
      }
      // What is a path is the project's, as the host's git names it.
      says("root=/srv/site\nrepo=no\n");
      expect(await addProject(host.machineId, "~/srv/site")).toMatchObject({
        existed: false,
        project: { path: "/srv/site", git: false },
      });
    } finally {
      await close();
    }
  });

  it("shares no connection while the socket directory is not the user's alone", async () => {
    const { world, lab, test, ssh, close } = await yard();
    try {
      const { host } = await lab();
      const sockets = join(world.dataDir, "ssh");
      const shared = (): boolean =>
        expectPresent(ssh.connections().at(-1)).some((one) =>
          one.startsWith("ControlPath="),
        );
      /** `-S none`: no connection shared, not over a socket of the user's config either (orca's rule). */
      const onItsOwn = (): boolean => {
        const at = expectPresent(ssh.connections().at(-1));
        const s = at.indexOf("-S");
        return s !== -1 && at[s + 1] === "none";
      };
      // Each test connects, to the host as it is reached then: each test here is of the host on
      // another port.
      let port = 2222;
      const again = async (): Promise<void> => {
        port = port === 2222 ? 2223 : 2222;
        await world.call("sshHosts", "update", { hostId: host.id, port });
        await test(host.id);
      };
      await test(host.id);
      expect(shared()).toBe(true);
      expect(onItsOwn()).toBe(false);
      // Open to the group or to others: a socket in it would be a way into a session, so none is
      // put there, and none of the user's config is used either.
      chmodSync(sockets, 0o755);
      await again();
      expect(shared()).toBe(false);
      expect(onItsOwn()).toBe(true);
      // Made the user's again, it is used again.
      chmodSync(sockets, 0o700);
      await again();
      expect(shared()).toBe(true);
      expect(onItsOwn()).toBe(false);
      // A link where the directory should be is not followed.
      const elsewhere = join(world.dataDir, "elsewhere");
      mkdirSync(elsewhere, { mode: 0o700 });
      renameSync(sockets, `${sockets}-moved`);
      symlinkSync(elsewhere, sockets);
      await again();
      expect(shared()).toBe(false);
      expect(onItsOwn()).toBe(true);
      // With no directory to put a socket in, or one whose path is too long for a socket, the
      // same: none of the user's is used. `ssh -G` reads the config only, and takes neither.
      const route = {
        host: "lab",
        port: 2222,
        username: "lab",
        identityFile: "",
        proxyCommand: "",
        jumpHost: "",
      };
      const without = sshArgs(route);
      expect(without).toEqual(expect.arrayContaining(["-S", "none"]));
      expect(without.some((one) => one.startsWith("ControlPath="))).toBe(false);
      const long = sshArgs(route, { socketDir: `/${"long".repeat(40)}` });
      expect(long).toEqual(expect.arrayContaining(["-S", "none"]));
      expect(configArgs("lab", {})).toEqual(["-G", "--", "lab"]);
    } finally {
      await close();
    }
  });

  it("dials a host that came from the config by its alias alone", async () => {
    const { world, ssh, close } = await yard({ config: CONFIG });
    try {
      await world.call("sshHosts", "importConfig", { aliases: ["lab"] });
      const { host } = await world.call<SshHostResults["test"]>(
        "sshHosts",
        "test",
        {
          hostId: expectPresent(world.sshHosts()[0]).id,
        },
      );
      expect(host.lastTest).toMatchObject({ ok: true });
      const at = expectPresent(ssh.connections()[0]);
      expect(at.slice(at.indexOf("--"), -1)).toEqual(["--", "lab"]);
      for (const flag of ["-p", "-l", "-i", "-J"]) {
        expect(at).not.toContain(flag);
      }
      expect(at.some((one) => one.startsWith("ProxyCommand="))).toBe(false);
    } finally {
      await close();
    }
  });

  it("keeps what a connection said of the host, asking once", async () => {
    const { world, home, lab, test, ssh, close } = await yard({}, usual);
    try {
      const { host } = await lab();
      const after = await test(host.id);
      expect(after.host.lastTest).toMatchObject({ ok: true, failure: null });
      expect(after.host).toMatchObject({ home, os: "linux" });
      expect(world.sshHosts()[0]).toMatchObject({ home, os: "linux" });
      expect(ssh.connections()).toHaveLength(1);
      // The second command on the host does not ask again.
      await world.call<PlaceListing>("places", "list", {
        machineId: host.machineId,
      });
      expect(ssh.connections()).toHaveLength(2);
      // The command is the shortest that says where home is.
      expect(expectPresent(ssh.connections()[0]).at(-1)).toContain("home=%s");
    } finally {
      await close();
    }
  });

  it("connects for every test, and what a test hears takes the place of what was kept", async () => {
    /** How a call ended, by its code and the kind of failure ssh's was; `answered` when it did. */
    const how = (call: Promise<unknown>): Promise<string> =>
      call.then(
        () => "answered",
        (error: WireError) =>
          `${error.problem?.code}:${String(error.problem?.params?.kind)}`,
      );
    const { world, home, lab, test, ssh, close } = await yard({}, usual);
    try {
      const { host } = await lab();
      const folder = (): Promise<unknown> =>
        world.call("places", "list", { machineId: host.machineId });
      expect((await test(host.id)).host.lastTest).toMatchObject({ ok: true });
      expect(ssh.connections()).toHaveLength(1);
      // Asked for every time: what a browse heard, or an earlier test heard, stands in for none.
      expect((await test(host.id)).host.lastTest).toMatchObject({ ok: true });
      expect(ssh.connections()).toHaveLength(2);
      // What it hears takes the place of what was kept: the host says another home now, and a
      // folder asked for goes by that one, without asking again.
      const elsewhere = "/yuki-no-such-home";
      ssh.plan({ says: `${FENCE}\nhome=${elsewhere}\nos=linux\ngit=no\n` });
      expect(await test(host.id)).toMatchObject({
        host: { home: elsewhere, lastTest: { ok: true } },
      });
      expect(world.sshHosts()[0]).toMatchObject({ home: elsewhere });
      ssh.plan({});
      expect(await how(folder())).toBe("not_found:undefined");
      expect(ssh.connections()).toHaveLength(4);
      expect(expectPresent(ssh.connections().at(-1)).at(-1)).toContain(
        `d='\\''${elsewhere}'\\''\n`,
      );
      // Then the host cannot be reached: the test says so, whatever it heard before.
      ssh.plan({ fail: { stderr: FAILURES.refused, code: 255, times: 1 } });
      expect((await test(host.id)).host.lastTest).toMatchObject({
        ok: false,
        failure: { kind: "refused" },
      });
      expect(expectPresent(world.sshHosts()[0]).lastTest).toMatchObject({
        ok: false,
        failure: { kind: "refused" },
      });
      expect(ssh.connections()).toHaveLength(5);
      // And what it heard is what the calls that pass by answer with now: the failure, at once.
      expect(await how(folder())).toBe("ssh_failed:refused");
      expect(ssh.connections()).toHaveLength(5);
      // Heard again, it is kept again.
      ssh.plan({});
      expect((await test(host.id)).host.lastTest).toMatchObject({ ok: true });
      expect(await folder()).toMatchObject({ path: home });
      expect(ssh.connections()).toHaveLength(7);
    } finally {
      await close();
    }
  }, 15_000);

  it("forgets a failure it remembered once the host answers, whichever connection says so", async () => {
    /** How a call ended, by its code and the kind of failure ssh's was; `answered` when it did. */
    const how = (call: Promise<unknown>): Promise<string> =>
      call.then(
        () => "answered",
        (error: WireError) =>
          `${error.problem?.code}:${String(error.problem?.params?.kind)}`,
      );
    const { world, lab, test, ssh, close } = await yard(
      { runMs: 10_000 },
      usual,
    );
    try {
      const { host } = await lab();
      const folder = (): Promise<unknown> =>
        world.call("places", "list", { machineId: host.machineId });
      // A folder is asked for: its connection is slow, and will answer.
      ssh.plan({ sleep: 600 });
      const browsing = folder();
      await until(
        () => ssh.connections().length === 1,
        "the browse's connection to begin",
      );
      // A test meanwhile fails at once.
      ssh.plan({ fail: { stderr: FAILURES.refused, code: 255, times: 1 } });
      expect((await test(host.id)).host.lastTest).toMatchObject({
        ok: false,
        failure: { kind: "refused" },
      });
      // The browse answers after that: the host has answered since the failure, and it is not
      // answered with any more.
      ssh.plan({});
      expect(await how(browsing)).toBe("answered");
      // Asked for now, it is the host that is asked (of what it is, and the listing), not the
      // failure answered with: the browse's answer was not kept, as a newer asking had taken its
      // place, so the host is asked once more.
      const before = ssh.connections().length;
      expect(await how(folder())).toBe("answered");
      expect(ssh.connections()).toHaveLength(before + 2);
    } finally {
      await close();
    }
  }, 15_000);

  it("keeps nothing of a host forgotten while a connection was under way when it is brought back", async () => {
    /** How a call ended, by its code and the kind of failure ssh's was; `answered` when it did. */
    const how = (call: Promise<unknown>): Promise<string> =>
      call.then(
        () => "answered",
        (error: WireError) =>
          `${error.problem?.code}:${String(error.problem?.params?.kind)}`,
      );
    const { world, home, lab, test, ssh, close } = await yard({}, usual);
    try {
      const { host } = await lab();
      const folder = (): Promise<unknown> =>
        world.call("places", "list", { machineId: host.machineId });
      // Said of itself once.
      expect((await test(host.id)).host).toMatchObject({ home, os: "linux" });
      // Forgotten and added again at once: the same record, brought back as described now. What
      // it said of itself before is not said of it.
      await world.call("sshHosts", "remove", { hostId: host.id });
      expect(await lab()).toMatchObject({
        existed: false,
        host: { id: host.id, home: null, os: null, lastTest: null },
      });
      // A connection is under way, slow, and fails; the host is forgotten before that comes.
      ssh.plan({
        sleep: 600,
        fail: { stderr: FAILURES.refused, code: 255, times: 1 },
      });
      const browsing = folder();
      await until(
        () => ssh.connections().length === 2,
        "the connection to begin",
      );
      await world.call("sshHosts", "remove", { hostId: host.id });
      expect(await how(browsing)).toBe("ssh_failed:refused");
      // Added again at once: no failure of the host that was forgotten is answered with.
      ssh.plan({});
      await lab();
      expect(await folder()).toMatchObject({ path: home });
      // The connection asked for now, of what the host is, and the listing: no shortcut.
      expect(ssh.connections()).toHaveLength(4);
    } finally {
      await close();
    }
  }, 15_000);

  it("keeps the result of the test begun last when two tests of one host answer out of order", async () => {
    let clock = 1000;
    const { world, lab, test, ssh, close } = await yard({
      runMs: 10_000,
      now: () => clock,
    });
    try {
      const { host } = await lab();
      // One client's test begins first, is slow, and fails.
      ssh.plan({
        sleep: 600,
        fail: { stderr: FAILURES.refused, code: 255, times: 1 },
      });
      const slow = test(host.id);
      await until(
        () => ssh.connections().length === 1,
        "the slow connection to begin",
      );
      // Another client's test begins later and answers first: it connects.
      clock = 2000;
      ssh.plan({});
      expect((await test(host.id)).host.lastTest).toMatchObject({
        at: 2000,
        ok: true,
      });
      // The slow one answers last: begun earlier, its result is the older one, and is not kept
      // over the newer.
      ssh.plan({});
      expect((await slow).host.lastTest).toMatchObject({
        at: 2000,
        ok: true,
        failure: null,
      });
      expect(expectPresent(world.sshHosts()[0]).lastTest).toMatchObject({
        at: 2000,
        ok: true,
      });
      expect(
        world.host.store.readOne(
          rowOf({ at: sqlNumber, ok: sqlNumber }),
          "SELECT last_test_at AS at, last_test_ok AS ok FROM ssh_host WHERE id = ?",
          host.id,
        ),
      ).toEqual({ at: 2000, ok: 1 });
    } finally {
      await close();
    }
  }, 15_000);

  it("says why a connection failed, and what to do, for each way ssh fails", async () => {
    const { world, lab, test, ssh, close } = await yard();
    try {
      const { host } = await lab();
      for (const [kind, stderr] of Object.entries(FAILURES) as [
        SshFailureKind,
        string,
      ][]) {
        ssh.plan({ fail: { stderr, code: 255, times: 1 } });
        const after = await test(host.id);
        expect(after.host.lastTest).toMatchObject({
          ok: false,
          failure: { kind },
        });
        const failure = expectPresent(
          expectPresent(after.host.lastTest).failure,
        );
        // A page shows the sentence and the step: one line, no code, no path at the start.
        expect(reads(failure.text), kind).toBe(true);
        expect(reads(`${failure.text} ${failure.next}`), kind).toBe(true);
        expect(expectPresent(world.sshHosts()[0]).lastTest).toEqual(
          after.host.lastTest,
        );
        expect(
          world.logs.some((line) =>
            line.includes(`[ssh] connection failed (${kind})`),
          ),
          kind,
        ).toBe(true);
      }
      // A connection that holds replaces the failure.
      ssh.plan({});
      expect((await test(host.id)).host.lastTest).toMatchObject({
        ok: true,
        failure: null,
      });
    } finally {
      await close();
    }
  });

  it("stops a command that does not answer in time, and one that says more than a command may", async () => {
    const { lab, test, ssh, close } = await yard();
    try {
      const { host } = await lab();
      ssh.plan({ sleep: 10_000 });
      const slow = await test(host.id);
      expect(slow.host.lastTest).toMatchObject({
        ok: false,
        failure: { kind: "timeout" },
      });
      expect(reads(expectPresent(slow.host.lastTest?.failure).text)).toBe(true);
      ssh.plan({ flood: true });
      const loud = await test(host.id);
      expect(loud.host.lastTest).toMatchObject({
        ok: false,
        failure: { kind: "other" },
      });
      expect(
        expectPresent(expectPresent(loud.host.lastTest).failure).text,
      ).toContain("more than could be read");
    } finally {
      await close();
    }
  });

  it("reads what a command said after a login banner", async () => {
    const { world, home, lab, test, ssh, close } = await yard({}, usual);
    try {
      const { host } = await lab();
      ssh.plan({ banner: "Welcome to the lab, lab.\nLast login: yesterday\n" });
      expect((await test(host.id)).host).toMatchObject({
        home,
        lastTest: { ok: true },
      });
      const listing = await world.call<PlaceListing>("places", "list", {
        machineId: host.machineId,
      });
      expect(listing.path).toBe(home);
      expect(listing.entries.map((one) => one.name)).toEqual([
        ".config",
        "my docs",
        "repo",
        "srv",
      ]);
    } finally {
      await close();
    }
  });

  it("says so when there is no ssh to run", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-ssh-"));
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
      dataDir: join(dir, "data"),
      ssh: { program: join(dir, "no-such-ssh"), configDir: join(dir, "ssh") },
    });
    try {
      await world.follow("sshHosts");
      const { host } = await world.call<SshHostResults["add"]>(
        "sshHosts",
        "add",
        { host: "lab" },
      );
      const after = await world.call<SshHostResults["test"]>(
        "sshHosts",
        "test",
        { hostId: host.id },
      );
      expect(after.host.lastTest).toMatchObject({
        ok: false,
        failure: { kind: "other" },
      });
      expect(
        expectPresent(expectPresent(after.host.lastTest).failure).text,
      ).toContain("ssh program is not on this machine");
      expect(reads(expectPresent(after.host.lastTest?.failure).text)).toBe(
        true,
      );
    } finally {
      await world.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("on the host", () => {
  it("walks its folders from the home, marking the ones that hold a repository", async () => {
    const { home, lab, test, world, ssh, close } = await yard({}, usual);
    try {
      const { host } = await lab();
      await test(host.id);
      const machineId = host.machineId;
      expect(
        await world.call<PlaceCapabilities>("places", "capabilities", {
          machineId,
        }),
      ).toMatchObject({
        flavor: "posix",
        home,
        git: true,
        gh: "missing",
        mkdir: false,
        cloneParent: { path: home, display: "~" },
      });
      const root = await world.call<PlaceListing>("places", "list", {
        machineId,
      });
      expect(root).toMatchObject({
        path: home,
        display: "~",
        parent: { path: join(home, ".."), display: join(home, "..") },
        crumbs: [{ name: "~", path: home }],
        truncated: false,
        drives: [],
      });
      expect(
        root.entries.map((one) => [
          one.name,
          one.git,
          one.hidden,
          one.display,
          one.projectId,
        ]),
      ).toEqual([
        [".config", false, true, "~/.config", null],
        ["my docs", false, false, "~/my docs", null],
        ["repo", true, false, "~/repo", null],
        ["srv", false, false, "~/srv", null],
      ]);
      expect(expectPresent(root.entries[2]).path).toBe(join(home, "repo"));
      const inside = await world.call<PlaceListing>("places", "list", {
        machineId,
        path: "~/my docs",
      });
      expect(inside).toMatchObject({
        path: join(home, "my docs"),
        display: "~/my docs",
        parent: { path: home, display: "~" },
        crumbs: [
          { name: "~", path: home },
          { name: "my docs", path: join(home, "my docs") },
        ],
        entries: [],
      });
      // The folder is one quoted word in the command, whatever is in its name.
      const command = expectPresent(
        expectPresent(ssh.connections().at(-1)).at(-1),
      );
      expect(command).toContain(`'${join(home, "my docs")}'`);
      expect(command).not.toContain(`cd ${join(home, "my docs")} `);
      // What is not there, and what is not a folder.
      await refused(
        world.call("places", "list", { machineId, path: "~/nope" }),
        "not_found",
      );
      await refused(
        world.call("places", "list", { machineId, path: "~/notes.txt" }),
        "not_directory",
      );
      await refused(
        world.call("places", "list", { machineId, path: "relative/thing" }),
        "not_absolute",
      );
    } finally {
      await close();
    }
  });

  it("names the files beside the folders when asked for them, after the folders, and never as projects", async () => {
    const { home, lab, test, world, ssh, addProject, close } = await yard(
      {},
      usual,
    );
    try {
      const { host } = await lab();
      await test(host.id);
      const machineId = host.machineId;
      // A link to a file is a file; so is a link to nothing, which is not a folder.
      symlinkSync(join(home, "notes.txt"), join(home, "link.txt"));
      symlinkSync(join(home, "nowhere"), join(home, "broken.txt"));
      writeFileSync(join(home, ".bashrc"), "");
      // A name with a newline in it is two pieces to the script, and neither is listed as a
      // file: a piece that is nothing there is not one.
      writeFileSync(join(home, "two\nlines.txt"), "");
      const asked = (args: Record<string, unknown> = {}) =>
        world.call<PlaceListing>("places", "list", {
          machineId,
          files: true,
          ...args,
        });
      const listed = await asked();
      expect(
        listed.entries.map((one) => [
          one.name,
          one.kind,
          one.git,
          one.hidden,
          one.display,
          one.projectId,
        ]),
      ).toEqual([
        [".config", undefined, false, true, "~/.config", null],
        ["my docs", undefined, false, false, "~/my docs", null],
        ["repo", undefined, true, false, "~/repo", null],
        ["srv", undefined, false, false, "~/srv", null],
        [".bashrc", "file", false, true, "~/.bashrc", null],
        ["broken.txt", "file", false, false, "~/broken.txt", null],
        ["link.txt", "file", false, false, "~/link.txt", null],
        ["notes.txt", "file", false, false, "~/notes.txt", null],
      ]);
      expect(listed.truncated).toBe(false);
      // The script is told once that files are wanted, as a number, and asks of each entry
      // whether it is a folder before it asks what else it is.
      const command = expectPresent(
        expectPresent(ssh.connections().at(-1)).at(-1),
      );
      expect(command).toContain("w=1");
      expect(command).toContain(
        'elif [ "$w" = 1 ] && { [ -e "$f" ] || [ -L "$f" ]; }',
      );
      // Asked of without `files`, a file is not listed, and the script is told so too.
      const directories = await world.call<PlaceListing>("places", "list", {
        machineId,
      });
      expect(directories.entries.map((one) => one.name)).toEqual([
        ".config",
        "my docs",
        "repo",
        "srv",
      ]);
      expect(expectPresent(ssh.connections().at(-1)).at(-1)).toContain("w=0");
      // Inside a folder, the same: a link to a folder is a folder, as it was before.
      writeFileSync(join(home, "my docs", "a.txt"), "");
      symlinkSync(
        join(home, "my docs", "a.txt"),
        join(home, "my docs", "to-a"),
      );
      symlinkSync(join(home, "repo"), join(home, "my docs", "to-repo"));
      const inside = await asked({ path: "~/my docs" });
      expect(
        inside.entries.map((one) => [one.name, one.kind, one.git]),
      ).toEqual([
        ["to-repo", undefined, true],
        ["a.txt", "file", false],
        ["to-a", "file", false],
      ]);
      // A file where a project's folder was is not the project: the project stays as it was.
      const { project } = await addProject(machineId, "~/srv/site");
      expect(project.path).toBe(join(home, "srv", "site"));
      rmSync(join(home, "srv", "site"), { recursive: true, force: true });
      writeFileSync(join(home, "srv", "site"), "");
      const nowAFile = await asked({ path: "~/srv" });
      expect(
        nowAFile.entries.map((one) => [one.name, one.kind, one.projectId]),
      ).toEqual([["site", "file", null]]);
      expect(
        world.projects().find((one) => one.id === project.id),
      ).toBeDefined();
    } finally {
      await close();
    }
  });

  it("lists, with the files, what is not hidden first when there is more than a list may hold, the folders before the files", async () => {
    const { lab, test, world, ssh, close } = await yard({}, (home) => {
      // 300 folders and 1,700 files: 2,000 entries, each kind under what the host reads.
      for (let at = 0; at < 200; at += 1) {
        mkdirSync(join(home, `shown-${String(at).padStart(4, "0")}`));
        writeFileSync(join(home, `file-${String(at).padStart(4, "0")}`), "");
      }
      for (let at = 0; at < 100; at += 1) {
        mkdirSync(join(home, `.hidden-${String(at).padStart(4, "0")}`));
        writeFileSync(join(home, `.secret-${String(at).padStart(4, "0")}`), "");
      }
      for (let at = 200; at < 1100; at += 1) {
        writeFileSync(join(home, `file-${String(at).padStart(4, "0")}`), "");
      }
      for (let at = 100; at < 600; at += 1) {
        writeFileSync(join(home, `.secret-${String(at).padStart(4, "0")}`), "");
      }
    });
    try {
      const { host } = await lab();
      await test(host.id);
      const listed = await world.call<PlaceListing>("places", "list", {
        machineId: host.machineId,
        files: true,
      });
      expect(listed.truncated).toBe(true);
      expect(listed.entries).toHaveLength(1000);
      // Every folder is there; then 700 files, the ones not hidden: the 1,000 left out are
      // files, the 600 hidden ones first.
      const folders = listed.entries.filter((one) => one.kind === undefined);
      const files = listed.entries.filter((one) => one.kind === "file");
      expect(folders).toHaveLength(300);
      expect(folders.filter((one) => one.hidden)).toHaveLength(100);
      expect(files).toHaveLength(700);
      expect(files.filter((one) => one.hidden)).toHaveLength(0);
      expect(files.every((one) => one.name.startsWith("file-"))).toBe(true);
      // The host read both kinds apart, so the files kept no folder from being read, and said
      // there is more.
      expect(expectPresent(ssh.connections().at(-1)).at(-1)).toContain(
        "m=$((m+1))",
      );
      // Shown by name within each kind.
      expect(folders.map((one) => one.name)).toEqual(
        [...folders.map((one) => one.name)].sort(),
      );
      expect(files.map((one) => one.name)).toEqual(
        [...files.map((one) => one.name)].sort(),
      );
    } finally {
      await close();
    }
  }, 15_000);

  it("reads a folder's files apart from its folders, each to its own cap, and says there is more", async () => {
    const { lab, test, world, close } = await yard(
      { runMs: 15_000 },
      (home) => {
        // Files sorted after every folder by their names, more than a listing reads: the folders
        // that come after them in `ls`'s order are read still.
        mkdirSync(join(home, "aaa"));
        for (let at = 0; at < 2050; at += 1) {
          writeFileSync(join(home, `fff-${String(at).padStart(6, "0")}`), "");
        }
        mkdirSync(join(home, "zzz"));
      },
    );
    try {
      const { host } = await lab();
      await test(host.id);
      const listed = await world.call<PlaceListing>("places", "list", {
        machineId: host.machineId,
        files: true,
      });
      expect(
        listed.entries
          .filter((one) => one.kind === undefined)
          .map((one) => one.name),
      ).toEqual(["aaa", "zzz"]);
      expect(listed.entries.filter((one) => one.kind === "file")).toHaveLength(
        998,
      );
      expect(listed.truncated).toBe(true);
    } finally {
      await close();
    }
  }, 30_000);

  it("says a scan of its folders for repositories cannot be made until it is connected, and asks nothing of ssh", async () => {
    const { lab, test, world, ssh, close } = await yard({}, usual);
    try {
      const { host } = await lab();
      await test(host.id);
      const asked = ssh.connections().length;
      const call = world.call("projects", "scanNested", {
        machineId: host.machineId,
        path: "~",
      });
      await refused(call, "not_connected");
      // Said as a person reads it, with no id in it.
      const said = await call.then(
        () => "",
        (error: WireError) => error.message,
      );
      expect(reads(said)).toBe(true);
      expect(said).not.toContain(host.machineId);
      await refused(
        world.call("projects", "scanNested", {
          machineId: "no-such-machine",
          path: "~",
        }),
        "unknown_machine",
      );
      expect(ssh.connections()).toHaveLength(asked);
    } finally {
      await close();
    }
  });

  it("resolves a typed path there, and does on it only what is reading", async () => {
    const { home, lab, test, world, close } = await yard({}, usual);
    try {
      const { host } = await lab();
      await test(host.id);
      const machineId = host.machineId;
      expect(
        await world.call<PlaceResolved>("places", "resolve", {
          machineId,
          path: "~/my docs/../srv/",
        }),
      ).toEqual({
        path: join(home, "srv"),
        display: "~/srv",
        exists: true,
        directory: true,
        realPath: realpathSync(join(home, "srv")),
      });
      expect(
        await world.call<PlaceResolved>("places", "resolve", {
          machineId,
          path: "~/notes.txt",
        }),
      ).toMatchObject({ exists: true, directory: false });
      expect(
        await world.call<PlaceResolved>("places", "resolve", {
          machineId,
          path: "/nowhere/at/all",
        }),
      ).toMatchObject({ exists: false, directory: false });
      // Searching, making a directory, listing repositories and cloning are done there by the
      // remote program, over a kept connection: a host that has none is asked of nothing yet.
      for (const [action, args] of [
        ["search", { query: "srv" }],
        ["mkdir", { parent: "~", name: "made" }],
        ["repos", { query: "" }],
        ["clone", { url: "https://example.com/a.git", parent: "~" }],
      ] as const) {
        await refused(
          world.call("places", action, { machineId, ...args }),
          "not_connected",
        );
      }
      expect(
        await world.call("places", "remember", { machineId, path: "~/srv" }),
      ).toEqual({});
      // A machine that is neither this one nor an SSH host.
      await refused(
        world.call("places", "list", { machineId: "no-such-machine" }),
        "unknown_machine",
      );
    } finally {
      await close();
    }
  });

  it("adds a folder there as a project: a work tree by its root, a plain folder as itself", async () => {
    const { home, lab, test, addProject, world, close } = await yard({}, usual);
    try {
      const { host } = await lab();
      await test(host.id);
      // A subdirectory of a work tree is the work tree's root.
      const inside = await addProject(host.machineId, "~/repo/packages/ui");
      expect(inside.existed).toBe(false);
      expect(inside.project).toMatchObject({
        machineId: host.machineId,
        path: join(home, "repo"),
        name: "repo",
        git: true,
        display: "~/repo",
        kind: "project",
        archived: false,
        tasks: { total: 0, done: 0 },
      });
      await until(
        () => world.projects().some((one) => one.id === inside.project.id),
        "the list to show the project",
      );
      expect(await addProject(host.machineId, "~/repo")).toMatchObject({
        existed: true,
        project: { id: inside.project.id },
      });
      // A folder in no work tree is a project too, as itself.
      const plain = await addProject(host.machineId, "~/srv", "The site");
      expect(plain).toMatchObject({
        existed: false,
        project: {
          path: join(home, "srv"),
          name: "The site",
          git: false,
          display: "~/srv",
        },
      });
      expect(await addProject(host.machineId, "~/srv/site")).toMatchObject({
        existed: false,
        project: { path: join(home, "srv", "site"), name: "site", git: false },
      });
      // The listing of the home shows the project there.
      const root = await world.call<PlaceListing>("places", "list", {
        machineId: host.machineId,
      });
      expect(root.entries.find((one) => one.name === "repo")?.projectId).toBe(
        inside.project.id,
      );
      await refused(addProject(host.machineId, "~/nope"), "not_found");
      await refused(addProject(host.machineId, "~/notes.txt"), "not_directory");
      // Only `add` reaches a host: a conversation's directory is this machine's.
      await refused(
        world.call("projects", "create", {
          machineId: host.machineId,
          path: "~/srv",
        }),
        "unknown_machine",
      );
      await until(
        () =>
          world.projects().filter((one) => one.machineId === host.machineId)
            .length === 3,
        "the host's three projects",
      );
    } finally {
      await close();
    }
  });

  it("refuses a task and a conversation in a project on a host for an agent of this machine's, and both for one of its own while the host is away", async () => {
    const { lab, connect, disconnect, standing, addProject, world, close } =
      await yard({ runs: true }, usual);
    try {
      const ada = await world.agent("Ada");
      const { host } = await lab();
      const { project } = await addProject(host.machineId, "~/srv");
      const make = (assignee: string) =>
        world.call<TaskResults["create"]>("tasks", "create", {
          projectId: project.id,
          tasks: [{ title: "Tidy", assignee }],
        });
      const chat = (agentIds: string[]) =>
        world.call("conversations", "create", {
          projectId: project.id,
          agentIds,
        });
      // Whoever is to work in a project is to run on the machine it is on, whatever stands.
      await refused(make(ada.id), "agent_other_machine");
      const sentence = await make(ada.id).then(
        () => "",
        (error: WireError) => error.message,
      );
      expect(reads(sentence)).toBe(true);
      expect(sentence).toContain("another machine");
      await refused(chat([ada.id]), "agent_other_machine");
      // An agent of the host's own, made there while it is linked.
      await connect(host.id);
      await standing(host.id, "connected");
      const far = await world.call<{ agent: { id: string } }>(
        "agents",
        "create",
        { name: "Far", runtime: "scripted", machineId: host.machineId },
      );
      // The host taken down: nothing can be asked of its machine, before anything is written.
      await disconnect(host.id);
      await refused(make(far.agent.id), "machine_offline");
      await refused(chat([far.agent.id]), "machine_offline");
      expect(
        world.host.store.readValue(sqlNumber, "SELECT COUNT(*) FROM task"),
      ).toBe(0);
      expect(world.conversations()).toEqual([]);
    } finally {
      await close();
    }
    // A connection put on the machine and taken down again, and the wait `close` gives a daemon
    // whose pid file a disconnect left behind: the neighbours that connect declare as much.
  }, 15_000);

  it("refuses a group whose projects are not all on one machine, naming the one that is not", async () => {
    const { lab, connect, standing, addProject, world, close } = await yard(
      {},
      usual,
    );
    try {
      const ada = await world.agent("Ada");
      const { host } = await lab();
      await connect(host.id);
      await standing(host.id, "connected");
      const { project: far } = await addProject(host.machineId, "~/srv");
      const here = join(world.dataDir, "here");
      mkdirSync(here, { recursive: true });
      const { project: near } = await world.project(here);
      // One machine at a time: one member's session starts in one directory, and a task of the
      // group makes a worktree a project on that machine.
      const asked = (projectIds: string[]) =>
        world.call("conversations", "create", {
          projectId: projectIds[0],
          projectIds,
          agentIds: [ada.id],
        });
      await refused(asked([near.id, far.id]), "project_other_machine");
      await refused(asked([far.id, near.id]), "project_other_machine");
      const sentence = await asked([near.id, far.id]).then(
        () => "",
        (error: WireError) => error.message,
      );
      expect(reads(sentence)).toBe(true);
      expect(sentence).toContain(far.name);
      expect(world.conversations()).toEqual([]);
    } finally {
      await close();
    }
  }, 30_000);

  it("forgets a host without touching what was its projects', which come back when it is added again", async () => {
    const { home, world, lab, test, addProject, close } = await yard({}, usual);
    try {
      const { host } = await lab({ name: "The lab" });
      await test(host.id);
      const { project } = await addProject(host.machineId, "~/srv");
      await until(
        () => world.projects().some((one) => one.id === project.id),
        "the list to show the project",
      );
      const removed = await world.call<SshHostResults["remove"]>(
        "sshHosts",
        "remove",
        {
          hostId: host.id,
        },
      );
      expect(removed).toEqual({
        hostId: host.id,
        machineId: host.machineId,
        projects: 1,
      });
      await until(
        () => !world.projects().some((one) => one.id === project.id),
        "the project to leave the list",
      );
      expect(world.sshHosts()).toEqual([]);
      // Recorded still, with its machine and its path; and nothing else is done with the machine.
      expect(
        world.host.store.readAll(
          rowOf({ machine_id: sqlText, path: sqlText }),
          "SELECT machine_id, path FROM directory WHERE id IN (SELECT directory_id FROM project_directory WHERE project_id = ?)",
          project.id,
        ),
      ).toEqual([{ machine_id: host.machineId, path: join(home, "srv") }]);
      expect(
        world.host.store.readOne(
          rowOf({ removed_at: sqlNumber }),
          "SELECT removed_at FROM ssh_host WHERE id = ?",
          host.id,
        )?.removed_at,
      ).toBeGreaterThan(0);
      await refused(
        world.call("places", "list", { machineId: host.machineId }),
        "unknown_machine",
      );
      await refused(
        world.call("sshHosts", "remove", { hostId: host.id }),
        "unknown_host",
      );
      // The same computer, port and user again: the same host, with what were its projects.
      const back = await lab({ name: "The lab, again" });
      expect(back).toMatchObject({
        existed: false,
        host: {
          id: host.id,
          machineId: host.machineId,
          name: "The lab, again",
        },
      });
      await until(
        () => world.projects().some((one) => one.id === project.id),
        "the project to come back",
      );
      expect(
        world.projects().find((one) => one.id === project.id),
      ).toMatchObject({ machineId: host.machineId });
    } finally {
      await close();
    }
  });

  it("lists the folders that are not hidden first when there is more than a list may hold", async () => {
    const { world, lab, test, ssh, close } = await yard({}, (home) => {
      for (let at = 0; at < 600; at += 1) {
        mkdirSync(join(home, `.hidden-${String(at).padStart(4, "0")}`));
        mkdirSync(join(home, `shown-${String(at).padStart(4, "0")}`));
      }
    });
    try {
      const { host } = await lab();
      await test(host.id);
      const root = await world.call<PlaceListing>("places", "list", {
        machineId: host.machineId,
      });
      expect(root.truncated).toBe(true);
      expect(root.entries).toHaveLength(1000);
      // Every folder that is not hidden is there; the 200 left out are hidden ones.
      expect(root.entries.filter((one) => !one.hidden)).toHaveLength(600);
      expect(root.entries.filter((one) => one.hidden)).toHaveLength(400);
      expect(root.entries.map((one) => one.name)).toEqual(
        [...root.entries.map((one) => one.name)].sort(),
      );
      // The listing is the system's own `ls`, not an alias.
      expect(expectPresent(ssh.connections().at(-1)).at(-1)).toContain(
        "command ls -1A",
      );
    } finally {
      await close();
    }
  }, 15_000);

  it("says there is more when the host stopped reading a huge directory", async () => {
    const { world, lab, test, close } = await yard(
      { runMs: 15_000 },
      (home) => {
        mkdirSync(join(home, "one"));
        mkdirSync(join(home, "two"));
        // Files past the count a listing looks at, sorted after the folders by their names.
        for (let at = 0; at < 20_050; at += 1) {
          writeFileSync(join(home, `zfile-${String(at).padStart(6, "0")}`), "");
        }
      },
    );
    try {
      const { host } = await lab();
      await test(host.id);
      const root = await world.call<PlaceListing>("places", "list", {
        machineId: host.machineId,
      });
      expect(root.entries.map((one) => one.name)).toEqual(["one", "two"]);
      expect(root.truncated).toBe(true);
    } finally {
      await close();
    }
  }, 30_000);

  it("finds a project on a host by the host's own paths, not by this machine's rules", async () => {
    // The rules of the host: POSIX, a trailing slash is nothing, and case matters only on a Mac.
    expect(remoteKey("/home/lab/Repo", "linux")).not.toBe(
      remoteKey("/home/lab/repo", "linux"),
    );
    expect(remoteKey("/home/lab/Repo", "darwin")).toBe(
      remoteKey("/home/lab/repo", "darwin"),
    );
    expect(remoteKey("/home/lab/Repo", null)).not.toBe(
      remoteKey("/home/lab/repo", null),
    );
    expect(remoteKey("/home/lab/repo/", "linux")).toBe("/home/lab/repo");
    expect(remoteKey("/", "linux")).toBe("/");
    // What the wire makes of it: the host says it is a Mac, so two spellings are one folder.
    const { home, lab, test, addProject, ssh, close } = await yard(
      {},
      (home) => {
        for (const name of ["Repo", "repo"]) {
          try {
            mkdirSync(join(home, name));
          } catch {
            // A file system that does not tell the two apart already has it.
          }
        }
      },
    );
    try {
      const { host } = await lab();
      ssh.plan({ says: `${FENCE}\nhome=${home}\nos=Darwin\ngit=no\n` });
      await test(host.id);
      ssh.plan({});
      const first = await addProject(host.machineId, "~/Repo");
      const second = await addProject(host.machineId, "~/repo");
      expect(first.existed).toBe(false);
      expect(second).toMatchObject({
        existed: true,
        project: { id: first.project.id, path: join(home, "Repo") },
      });
    } finally {
      await close();
    }
  });

  it("quotes whatever a folder is called, so that its path is one word of the remote command", async () => {
    const names = [
      "it's",
      String.raw`back\slash`,
      "dollar$(id)",
      "tick`id`",
      "semi;colon",
      "and&&and",
      "pipe|cat",
      "star*",
      "~root",
      "-leading",
      "中文目录",
      "tab\tname",
      'quote"name',
      "hash#name",
      "bang!name",
      "%s%d%h",
      "..dots",
    ];
    const { home, lab, test, world, ssh, addProject, close } = await yard(
      {},
      (home) => {
        for (const name of names) {
          mkdirSync(join(home, name));
        }
        // Reached by a typed path, though a listing does not show it as itself.
        mkdirSync(join(home, "line\nbreak"));
      },
    );
    /** The script of a remote command, read back as the login shell reads it. */
    const scriptOf = (command: string): string => {
      expect(command.startsWith("sh -c '")).toBe(true);
      return command
        .slice("sh -c '".length, -1)
        .replaceAll(String.raw`'\''`, "'");
    };
    /** One word for the shell of the host, as the test writes it itself (`'` by `'\''`). */
    const word = (value: string): string =>
      `'${value.split("'").join(String.raw`'\''`)}'`;
    try {
      const { host } = await lab();
      await test(host.id);
      const machineId = host.machineId;
      // The home lists them all, in this machine's order; the one with a newline in its name
      // is not listed at all (its lines are not names of anything).
      const root = await world.call<PlaceListing>("places", "list", {
        machineId,
      });
      const shown = root.entries.map((one) => one.name);
      expect(shown).toEqual(
        [...names].sort((a, b) =>
          a.toLowerCase() < b.toLowerCase()
            ? -1
            : a.toLowerCase() > b.toLowerCase()
              ? 1
              : a < b
                ? -1
                : 1,
        ),
      );

      for (const name of names) {
        const listing = await world.call<PlaceListing>("places", "list", {
          machineId,
          path: `~/${name}`,
        });
        expect(listing.path, name).toBe(join(home, name));
        const command = expectPresent(
          expectPresent(ssh.connections().at(-1)).at(-1),
        );
        // Read back as the login shell reads it, the command is the listing of that path, and
        // of nothing a name in it could have made: the path is one quoted word, a quote in the
        // name included, and no such quote is left loose in what ssh was given.
        expect(scriptOf(command), name).toContain(
          `d=${word(join(home, name))}\n`,
        );
        expect(command, name).not.toContain("it's");
      }
      // A path with a newline in it is one word too, with the newline in it.
      const broken = join(home, "line\nbreak");
      expect(
        await world.call<PlaceResolved>("places", "resolve", {
          machineId,
          path: "~/line\nbreak",
        }),
      ).toMatchObject({ path: broken, exists: true, directory: true });
      const resolving = expectPresent(
        expectPresent(ssh.connections().at(-1)).at(-1),
      );
      expect(resolving).toContain(word(broken));
      expect(scriptOf(resolving)).toBe(
        [
          `printf '%s\\n' '${FENCE}'`,
          `p=${word(broken)}`,
          String.raw`if [ -d "$p" ]; then printf "d\n"; (cd -P -- "$p" >/dev/null 2>&1 && pwd -P) || true; elif [ -e "$p" ] || [ -L "$p" ]; then printf "f\n"; else printf "n\n"; fi`,
        ].join("\n"),
      );
      // Adding a project asks the same way.
      const added = await addProject(machineId, "~/it's");
      expect(added.project.path).toBe(join(home, "it's"));
      const command = expectPresent(ssh.connections().at(-1)?.at(-1));
      expect(scriptOf(command)).toContain(`d=${word(join(home, "it's"))}\n`);
    } finally {
      await close();
    }
  }, 30_000);

  it("reads the files of a project on a host there, by its remote program, and reads none of them here when it cannot be asked", async () => {
    const {
      world,
      home,
      lab,
      addProject,
      close,
      connect,
      disconnect,
      standing,
    } = await yard({ runs: true }, usual);
    try {
      const { host } = await lab();
      const { project } = await addProject(host.machineId, "~/srv");
      expect(project.path).toBe(join(home, "srv"));
      // On the host: a file, a folder with one in it, and a directory a project holds without
      // being it.
      mkdirSync(join(home, "srv", "site"), { recursive: true });
      mkdirSync(join(home, "srv", "node_modules", "x"), { recursive: true });
      writeFileSync(join(home, "srv", "README.md"), "");
      writeFileSync(join(home, "srv", "site", "a-file.txt"), "");
      writeFileSync(join(home, "srv", "node_modules", "x", "i.js"), "");
      const files = (limit?: number) =>
        world.call<ProjectResults["files"]>("projects", "files", {
          projectId: project.id,
          ...(limit === undefined ? {} : { limit }),
        });
      // With no program joined, nothing is asked and nothing is read here, whatever the same
      // path holds on this machine.
      await refused(files(), "not_connected");
      await connect(host.id);
      await standing(host.id, "connected");
      expect(await files()).toEqual({
        files: ["README.md", "site/a-file.txt"],
        truncated: false,
      });
      expect(await files(1)).toEqual({
        files: ["README.md"],
        truncated: true,
      });
      // The connection taken down takes the program with it: the files are the host's still.
      await disconnect(host.id);
      await standing(host.id, "disconnected");
      await refused(files(), "not_connected");
      // A project of this machine's is read here.
      const dir = join(world.dataDir, "local");
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "src", "main.ts"), "");
      const local = await world.project(dir);
      expect(
        await world.call<ProjectResults["files"]>("projects", "files", {
          projectId: local.project.id,
        }),
      ).toEqual({ files: ["src/main.ts"], truncated: false });
    } finally {
      await close();
    }
  }, 30_000);

  it("checks the project a task would work in, not the one its call names beside a parent or a conversation", async () => {
    const { lab, test, addProject, world, close } = await yard(
      { runs: true },
      usual,
    );
    try {
      const { host } = await lab();
      await test(host.id);
      const { project: onHost } = await addProject(host.machineId, "~/srv");
      const local = await world.project();
      const ada = await world.agent("Ada");
      const parentResult = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: local.project.id,
          // In the backlog, so that nothing starts running.
          status: "backlog",
          tasks: [{ title: "Parent", assignee: ada.id }],
        },
      );
      const parent = expectPresent(parentResult.tasks[0]);
      // Under a parent of this machine's project, with a project on a host named beside it:
      // the parent's is the project worked in, as `board.make` takes it.
      const made = await world.call<TaskResults["create"]>("tasks", "create", {
        parent: parent.id,
        projectId: onHost.id,
        status: "backlog",
        tasks: [{ title: "Under it", assignee: ada.id }],
      });
      expect(made.tasks[0]).toMatchObject({ projectId: local.project.id });
      // In a conversation's case the same.
      const chat = await world.chat("Grace");
      const inChat = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          conversationId: chat.conversation.id,
          projectId: onHost.id,
          status: "backlog",
          tasks: [{ title: "In the chat", assignee: chat.agent.id }],
        },
      );
      expect(inChat.tasks[0]).toMatchObject({
        projectId: chat.project.project.id,
      });
      // Where the project on the host is the one worked in, an agent of this machine's is
      // refused still: it runs on another machine than the project.
      await refused(
        world.call("tasks", "create", {
          projectId: onHost.id,
          tasks: [{ title: "Nope", assignee: ada.id }],
        }),
        "agent_other_machine",
      );
      expect(
        world.host.store.readValue(
          sqlNumber,
          "SELECT COUNT(*) FROM task WHERE project_id = ?",
          onHost.id,
        ),
      ).toBe(0);
    } finally {
      await close();
    }
  });
});

describe("changing a host", () => {
  it("keeps the last test for a name, and drops it for a new way to reach the host", async () => {
    const { world, home, add, lab, test, close } = await yard({}, usual);
    try {
      const { host } = await lab({ name: "The lab" });
      await test(host.id);
      const renamed = await world.call<SshHostResults["update"]>(
        "sshHosts",
        "update",
        {
          hostId: host.id,
          name: "The lab, renamed",
        },
      );
      expect(renamed.host).toMatchObject({
        name: "The lab, renamed",
        lastTest: { ok: true },
        home,
      });
      // Another way to it: what the last connection said is not known to hold.
      const moved = await world.call<SshHostResults["update"]>(
        "sshHosts",
        "update",
        {
          hostId: host.id,
          host: "lab@lab2",
          port: 2223,
          username: null,
        },
      );
      expect(moved.host).toMatchObject({
        host: "lab2",
        username: "lab",
        port: 2223,
        name: "The lab, renamed",
        lastTest: null,
        home: null,
      });
      // The name typed with the host is the user name, the port a field.
      const typed = await world.call<SshHostResults["update"]>(
        "sshHosts",
        "update",
        {
          hostId: host.id,
          host: "root@lab3:2200",
        },
      );
      expect(typed.host).toMatchObject({
        host: "lab3",
        username: "root",
        port: 2200,
        name: "The lab, renamed",
      });
      await refused(
        world.call("sshHosts", "update", { hostId: host.id, port: 0 }),
        "port_invalid",
      );
      await refused(
        world.call("sshHosts", "update", { hostId: "no-such-host" }),
        "unknown_host",
      );
      // Another host reaches that computer, port and user already.
      const other = await add({
        host: "other.example",
        port: 2200,
        username: "root",
      });
      await refused(
        world.call("sshHosts", "update", {
          hostId: host.id,
          host: "other.example",
        }),
        "host_exists",
      );
      expect(world.sshHosts()).toHaveLength(2);
      void other;
    } finally {
      await close();
    }
  });

  it("makes a host of the config one described by hand when how it is reached changes", async () => {
    const { world, ssh, close } = await yard({ config: CONFIG });
    try {
      await world.call("sshHosts", "importConfig", { aliases: ["lab"] });
      const id = expectPresent(world.sshHosts()[0]).id;
      const moved = await world.call<SshHostResults["update"]>(
        "sshHosts",
        "update",
        {
          hostId: id,
          username: "root",
        },
      );
      expect(moved.host).toMatchObject({
        host: "lab",
        username: "root",
        source: "manual",
        configHost: "lab",
      });
      await world.call<SshHostResults["test"]>("sshHosts", "test", {
        hostId: id,
      });
      // Described by hand now: what the record says is passed to ssh.
      const args = expectPresent(ssh.connections()[0]);
      expect(args).toContain("-l");
      expect(args.at(args.indexOf("-l") + 1)).toBe("root");
    } finally {
      await close();
    }
  });
});

describe("what is kept", () => {
  it("holds no key: the state names a key by its path and the log names nothing of it", async () => {
    const key = keyFile();
    const { world, lab, test, ssh, close } = await yard();
    try {
      const { host } = await lab({
        identityFile: key.path,
        proxyCommand: "corkscrew proxy.internal 8080",
      });
      // A failure is logged too: that is when the most might be said.
      ssh.plan({
        fail: {
          stderr: "lab@127.0.0.1: Permission denied (publickey).\n",
          code: 255,
          times: 1,
        },
      });
      await test(host.id);
      ssh.plan({});
      await test(host.id);
      const log = world.logs.join("\n");
      const state = JSON.stringify(world.client.state());
      for (const text of [log, state]) {
        expect(text).not.toContain("SECRET");
        expect(text).not.toContain("BEGIN OPENSSH PRIVATE KEY");
      }
      // The log names neither the key nor the proxy; the state names the key by its path,
      // for the page to show, and the proxy command is the record's, as the form edits it.
      expect(state).toContain(key.path);
      expect(state).toContain("corkscrew");
      expect(log).not.toContain(key.path);
      expect(log).not.toContain("corkscrew");
    } finally {
      await close();
      key.drop();
    }
  });

  it("sorts a failed sign-in by ssh's own words, which a proxy command's words are not", async () => {
    const { lab, test, ssh, close } = await yard();
    try {
      const { host } = await lab();
      /** The kind of the failure the next connection is sorted as. */
      const kindOf = async (
        stderr: string,
      ): Promise<SshFailureKind | undefined> => {
        ssh.plan({ fail: { stderr, code: 255, times: 1 } });
        return (await test(host.id)).host.lastTest?.failure?.kind;
      };
      // ssh refusing a sign-in: the ways it offered in brackets, or asking to try again (orca's rule).
      for (const stderr of [
        "lab@127.0.0.1: Permission denied (publickey).\n",
        "lab@127.0.0.1: Permission denied (publickey,password).\n",
        "lab@127.0.0.1: Permission denied, please try again.\n",
        'Load key "/home/lab/.ssh/id_lab": invalid format\n',
        'Load key "/home/lab/.ssh/id_lab": Permission denied\n',
        "Too many authentication failures\n",
      ]) {
        expect(await kindOf(stderr), stderr).toBe("auth");
      }
      // A proxy command runs on this computer, and may say anything: the same words are not a sign-in refused.
      for (const stderr of [
        "Permission denied\n",
        "nc: proxy.example 8080: Permission denied\nssh_exchange_identification: Connection closed by remote host\n",
      ]) {
        expect(await kindOf(stderr), stderr).toBe("other");
      }
    } finally {
      await close();
    }
  });
});
