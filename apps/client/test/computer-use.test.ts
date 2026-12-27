import {
  COMPUTER_USE_DECISIONS,
  type InteractionView,
} from "@yuki/client-contracts";
import { WireError } from "@yuki/client-contracts/wire";
import { expect, test } from "nsh/test";
import {
  computerUseDecisions,
  computerUseRefusalText,
} from "../src/services/computer-use";
import {
  problemHasDetail,
  problemReason,
  problemText,
} from "../src/services/problem-text";

const withOptions = (options: string[]): Pick<InteractionView, "options"> => ({
  options,
});

test("the three answers are known by the contract's codes, each in its place, and by nothing else", () => {
  expect(
    computerUseDecisions(withOptions([...COMPUTER_USE_DECISIONS])),
  ).toEqual([...COMPUTER_USE_DECISIONS]);
  // The same codes in another order are not them: which is which is the contract's to fix.
  expect(
    computerUseDecisions(withOptions(["allow_always", "allow_once", "refuse"])),
  ).toBeUndefined();
  // One missing, one extra.
  expect(
    computerUseDecisions(withOptions(["allow_once", "refuse"])),
  ).toBeUndefined();
  expect(
    computerUseDecisions(
      withOptions(["allow_once", "allow_always", "refuse", "perhaps"]),
    ),
  ).toBeUndefined();
  // Three options in words, the host's or the client's own: what an older host sent, which
  // says nothing about which is which.
  expect(
    computerUseDecisions(withOptions(["允许这一轮", "一直允许", "不允许"])),
  ).toBeUndefined();
  expect(
    computerUseDecisions(
      withOptions(["Allow this turn", "Always allow", "Don't allow"]),
    ),
  ).toBeUndefined();
});

test("a refusal for the code is said in the client's words, wherever a failure is worded", () => {
  const required = new WireError(
    "server",
    "Type the four-digit code shown on the Computer Use page.",
    { code: "proof_required" },
  );
  const wrong = new WireError(
    "server",
    "That is not the code shown on the Computer Use page. Read it again and retry.",
    { code: "proof_wrong" },
  );
  expect(computerUseRefusalText(required)).toBe(
    "Type the four-digit code shown here",
  );
  expect(computerUseRefusalText(wrong)).toBe(
    "That is not the code shown. Read it again and type it",
  );
  // As every failure of the host is worded: the same sentence, and the host's own under Details.
  expect(problemText(wrong)).toBe(
    "That is not the code shown. Read it again and type it",
  );
  expect(problemHasDetail(wrong)).toBe(true);
  expect(problemReason(wrong)).toBe(
    "That is not the code shown. Read it again and type it",
  );
  // Any other refusal is the host's to say, in its own sentence.
  const other = new WireError("server", "The helper is not running.");
  expect(computerUseRefusalText(other)).toBeUndefined();
  expect(problemText(other)).toBe("The helper is not running.");
  expect(
    computerUseRefusalText(
      new WireError("server", "no", { code: "helper_error" }),
    ),
  ).toBeUndefined();
  expect(computerUseRefusalText(new Error("proof_wrong"))).toBeUndefined();
  expect(computerUseRefusalText(undefined)).toBeUndefined();
});
