import type { SshHostView } from "@yuki/client-contracts";
import { DEFAULT_PORT } from "../../../services/ssh-hosts";
import { CodeBlock } from "../../../ui/code-block";
import { uiText } from "../../../i18n";

/**
 * The command that forgets a host's old key in the user's own `known_hosts`, as a person runs it
 * in a terminal: `ssh-keygen -R`, on the host as OpenSSH writes it there (`[host]:port` off the
 * default port). The key Yuki kept itself is forgotten by the command in the host's Details,
 * which names Yuki's file.
 */
export function forgetKeyCommand(
  host: Pick<SshHostView, "host" | "port">,
): string {
  const target =
    host.port && host.port !== DEFAULT_PORT
      ? `[${host.host}]:${host.port}`
      : host.host;
  const word = /[\s'[\]]/.test(target)
    ? `'${target.replaceAll("'", `'\\''`)}'`
    : target;
  return `ssh-keygen -R ${word}`;
}

/** Under a changed key's sentence: the command for the user's own file, to copy and run (after orca, which puts it in the sentence). */
export function ForgetKeyLine(props: { host: SshHostView }) {
  return (
    <CodeBlock
      title={uiText("sshForgetKeyCommand")}
      code={forgetKeyCommand(props.host)}
      copyLabel={uiText("copy")}
    />
  );
}
