/*
 * The askpass helper: what OpenSSH runs (`SSH_ASKPASS`) when it needs a word of the user, a key's
 * passphrase or an account's password, and has no terminal to read it from.
 *
 * The host copies this file beside a two-line wrapper into its data directory, and tells ssh the
 * wrapper as `SSH_ASKPASS` (`ssh/run.ts`). ssh runs it with its question as the one argument, and
 * in the environment ssh was given, where the host left the path of a Unix socket that is this
 * one ssh's alone (`YUKI_SSH_ASKPASS`, `ssh/askpass.ts`). The question is brought there, as
 * one line of JSON; the host asks the user of it through the page (`sshHosts`'s `prompt`), and
 * the word comes back as one line of JSON. It is printed for ssh, and written nowhere else: not
 * to a log, not to a file, and it is in no argument.
 *
 * Plain JavaScript and nothing but `node:net`, as it is run by whatever node runs the host
 * (`process.execPath`, named in the wrapper): no package of the host's can be imported here.
 */
import { createConnection } from "node:net";

/** The socket the host listens on for this ssh's questions. */
const socket = process.env.YUKI_SSH_ASKPASS;
/** What ssh asked, as it put it. */
const question = process.argv[2];

if (socket === undefined || socket === "" || question === undefined) {
  process.exit(1);
}

const connection = createConnection(socket);
let heard = "";
let done = false;

/** End, having said the word (which ssh reads up to its end of line) or nothing. */
const finish = (status, word) => {
  if (done) {
    return;
  }
  done = true;
  connection.destroy();
  if (word === undefined) {
    process.exit(status);
    return;
  }
  // Waited for: a word left in a pipe when the process is gone is not read.
  process.stdout.write(`${word}\n`, () => process.exit(status));
};

connection.on("error", () => {
  finish(1);
});
connection.on("connect", () => {
  connection.write(`${JSON.stringify({ question })}\n`);
});
connection.on("data", (chunk) => {
  heard += chunk.toString("utf8");
  const end = heard.indexOf("\n");
  if (end === -1) {
    return;
  }
  let answer = null;
  try {
    answer = JSON.parse(heard.slice(0, end));
  } catch {
    // Not an answer: declined.
  }
  const word =
    answer !== null && typeof answer.value === "string"
      ? answer.value
      : undefined;
  finish(word === undefined ? 1 : 0, word);
});
connection.on("end", () => {
  finish(1);
});
connection.on("close", () => {
  finish(1);
});
// The host gives a word two minutes and then declines it itself; past well after that, nothing
// answers, and neither does this.
setTimeout(() => {
  finish(1);
}, 180_000);
